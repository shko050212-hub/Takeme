import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Inject,
  forwardRef,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Between, LessThanOrEqual, MoreThanOrEqual, In } from 'typeorm';
import {
  ApprovalRequest,
  ApprovalStatus,
  ChangeRequestType,
  RequestDirection,
} from '../entities/approval-request.entity';
import { Student } from '../entities/student.entity';
import { ScheduleOverride, OverrideType } from '../entities/schedule-override.entity';
import { PickupPoint } from '../entities/pickup-point.entity';
import { User, UserRole } from '../entities/user.entity';
import { Vehicle } from '../entities/vehicle.entity';
import { Academy } from '../entities/academy.entity';
import { Notification } from '../entities/notification.entity';
import { AcademyHoliday, CalendarEventType } from '../entities/academy-holiday.entity';
import { StudentSchedule } from '../entities/student-schedule.entity';
import { LocationGateway } from '../teacher/location.gateway';
import { ChatService } from '../chat/chat.service';
import { RoutingService } from '../routing/routing.service';
import {
  getStudentClassName,
  isSameClass,
  kstDateString,
  isValidDateString,
} from '../utils/school.util';
import { isNotificationEnabled } from '../utils/notification.util';

export function typeToKorean(type: ChangeRequestType | string): string {
  switch (type) {
    case ChangeRequestType.ABSENCE:
      return '결석';
    case ChangeRequestType.LATENESS:
      return '지각';
    case ChangeRequestType.INDIVIDUAL_DISMISSAL:
      return '개별 하원';
    case ChangeRequestType.PICKUP:
      return '학부모 직접 픽업';
    case ChangeRequestType.NO_SHUTTLE:
      return '셔틀 미이용';
    case ChangeRequestType.ONE_TIME_BOARDING:
      return '일회성 탑승';
    case ChangeRequestType.CHANGE_LOCATION:
      return '정류장/위치 변경';
    default:
      return '일정 변경';
  }
}

function mapToOverrideType(type: ChangeRequestType | string): OverrideType {
  switch (type) {
    case ChangeRequestType.ABSENCE:
      return OverrideType.ABSENCE;
    case ChangeRequestType.LATENESS:
      return OverrideType.LATENESS;
    case ChangeRequestType.INDIVIDUAL_DISMISSAL:
      return OverrideType.INDIVIDUAL_DISMISSAL;
    case ChangeRequestType.PICKUP:
      return OverrideType.PICKUP;
    case ChangeRequestType.NO_SHUTTLE:
      return OverrideType.NO_SHUTTLE;
    case ChangeRequestType.ONE_TIME_BOARDING:
      return OverrideType.ONE_TIME_BOARDING;
    case ChangeRequestType.CHANGE_LOCATION:
    default:
      return OverrideType.CHANGE_LOCATION;
  }
}

/** 셔틀 탑승·픽업 관련 신청: 알림을 담임교사가 아니라 차량교사가 받는다 */
const SHUTTLE_REQUEST_TYPES = new Set<ChangeRequestType>([
  ChangeRequestType.ONE_TIME_BOARDING,
  ChangeRequestType.NO_SHUTTLE,
  ChangeRequestType.CHANGE_LOCATION,
  ChangeRequestType.PICKUP,
  ChangeRequestType.INDIVIDUAL_DISMISSAL,
]);

@Injectable()
export class ApprovalService {
  constructor(
    @InjectRepository(ApprovalRequest)
    private readonly approvalRepo: Repository<ApprovalRequest>,
    @InjectRepository(Student)
    private readonly studentRepo: Repository<Student>,
    @InjectRepository(ScheduleOverride)
    private readonly overrideRepo: Repository<ScheduleOverride>,
    @InjectRepository(PickupPoint)
    private readonly pickupPointRepo: Repository<PickupPoint>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(Vehicle)
    private readonly vehicleRepo: Repository<Vehicle>,
    @InjectRepository(Academy)
    private readonly academyRepo: Repository<Academy>,
    @InjectRepository(Notification)
    private readonly notificationRepo: Repository<Notification>,
    @InjectRepository(AcademyHoliday)
    private readonly holidayRepo: Repository<AcademyHoliday>,
    @InjectRepository(StudentSchedule)
    private readonly scheduleRepo: Repository<StudentSchedule>,
    @Inject(forwardRef(() => LocationGateway))
    private readonly locationGateway: LocationGateway,
    @Inject(forwardRef(() => ChatService))
    @Optional()
    private readonly chatService?: ChatService,
    @Inject(forwardRef(() => RoutingService))
    @Optional()
    private readonly routingService?: RoutingService,
  ) {}

  private isPointInPolygon(point: [number, number], vs: [number, number][]): boolean {
    const x = point[0], y = point[1];
    let inside = false;
    for (let i = 0, j = vs.length - 1; i < vs.length; j = i++) {
      const xi = vs[i][0], yi = vs[i][1];
      const xj = vs[j][0], yj = vs[j][1];
      const intersect = ((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  private getDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
              Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  /**
   * 탑승 좌표(lat, lng)를 기준으로 가장 적합한 차량을 자동 판별:
   * 1순위: 해당 좌표가 차량의 운행 구역(polygonCoordinates) 내부에 속하는 차량
   * 2순위: 구역 경계선/중심점과 가장 가까운 차량
   */
  async findBestVehicleForPoint(academyId: number, lat: number, lng: number): Promise<Vehicle | null> {
    const vehicles = await this.vehicleRepo.find({
      where: { academy: { id: academyId } },
      relations: { teacherUser: true, driverUser: true },
      order: { busNumber: 'ASC' },
    });
    if (vehicles.length === 0) return null;

    // 1. Polygon containment
    for (const v of vehicles) {
      let pts: [number, number][] = [];
      try {
        pts = typeof v.polygonCoordinates === 'string' ? JSON.parse(v.polygonCoordinates) : (v.polygonCoordinates || []);
      } catch (_) {}
      if (Array.isArray(pts) && pts.length >= 3 && this.isPointInPolygon([lat, lng], pts)) {
        return v;
      }
    }

    // 2. Minimum distance to vehicle polygon/points
    let minDistance = Infinity;
    let closestVehicle: Vehicle = vehicles[0];
    for (const v of vehicles) {
      let pts: [number, number][] = [];
      try {
        pts = typeof v.polygonCoordinates === 'string' ? JSON.parse(v.polygonCoordinates) : (v.polygonCoordinates || []);
      } catch (_) {}
      if (Array.isArray(pts) && pts.length > 0) {
        for (const pt of pts) {
          const dist = this.getDistanceKm(lat, lng, pt[0], pt[1]);
          if (dist < minDistance) {
            minDistance = dist;
            closestVehicle = v;
          }
        }
      }
    }
    return closestVehicle;
  }

  private static systemNotificationHandler: ((
    academyId: number | null,
    category: 'ABSENT' | 'SHUTTLE_REQUEST' | 'PICKUP' | 'PAYMENT_REQUEST' | 'PAYMENT_DECISION' | 'GENERAL',
    title: string,
    content: string,
    extra?: any,
  ) => Promise<any>) | null = null;

  public static registerSystemNotificationHandler(handler: any) {
    ApprovalService.systemNotificationHandler = handler;
  }

  private async notifySystemNotification(
    academyId: number | null,
    category: 'ABSENT' | 'SHUTTLE_REQUEST' | 'PICKUP' | 'PAYMENT_REQUEST' | 'PAYMENT_DECISION' | 'GENERAL',
    title: string,
    content: string,
    extra?: any,
  ) {
    if (ApprovalService.systemNotificationHandler) {
      try {
        await ApprovalService.systemNotificationHandler(academyId, category, title, content, extra);
      } catch (err) {
        console.error('[ApprovalService] System notification error:', err);
      }
    } else if (this.chatService && academyId) {
      try {
        await this.chatService.sendSystemNotification(academyId, category, title, content, extra);
      } catch (err) {
        console.error('[ApprovalService] Fallback chatService system notification error:', err);
      }
    }
  }

  /**
   * 차량의 특정 날짜 승차 예정 인원 계산
   */
  async getVehiclePassengerCount(vehicleId: number, targetDate: string): Promise<number> {
    const dateObj = new Date(targetDate + 'T00:00:00Z');
    const days = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
    const dayOfWeek = days[dateObj.getUTCDay()];

    // 1. 해당 차량에 배정된 기본 원아 수 (students 테이블 우선, 없을 경우 schedule 테이블 폴백)
    let baseCount = await this.studentRepo.count({
      where: {
        assignedVehicle: { id: vehicleId },
        isNotRiding: false,
      },
    });
    if (baseCount === 0) {
      baseCount = await this.scheduleRepo.count({
        where: {
          assignedVehicle: { id: vehicleId },
          dayOfWeek,
        },
      });
    }

    // 2. 해당 날짜 승인된 결석 수 (제외)
    const absenceCount = await this.overrideRepo.count({
      where: {
        startDate: LessThanOrEqual(targetDate),
        endDate: MoreThanOrEqual(targetDate),
        overrideType: OverrideType.ABSENCE,
        student: { assignedVehicle: { id: vehicleId } },
      },
    });

    // 3. 해당 날짜 해당 차량으로 승인된 일회성 탑승/위치변경 수 (추가)
    const additionalCount = await this.overrideRepo.count({
      where: {
        startDate: LessThanOrEqual(targetDate),
        endDate: MoreThanOrEqual(targetDate),
        newVehicleId: vehicleId,
      },
    });

    return Math.max(0, baseCount - absenceCount + additionalCount);
  }

  /**
   * 동일 기관 내 다른 여유 차량 후보 목록 조회 (정원 초과 시 추천용)
   */
  async getVehicleCapacityCandidates(academyId: number, targetDate: string, excludeVehicleId?: number) {
    const vehicles = await this.vehicleRepo.find({
      where: { academy: { id: academyId } },
      order: { busNumber: 'ASC' },
    });

    const candidates: Array<{
      vehicleId: number;
      busNumber: string;
      plateNumber: string | null;
      capacity: number;
      currentCount: number;
      availableSeats: number;
    }> = [];

    for (const v of vehicles) {
      if (excludeVehicleId && v.id === excludeVehicleId) continue;
      const count = await this.getVehiclePassengerCount(v.id, targetDate);
      const capacity = v.capacity || 25;
      const availableSeats = Math.max(0, capacity - count);
      candidates.push({
        vehicleId: v.id,
        busNumber: v.busNumber,
        plateNumber: v.plateNumber || null,
        capacity,
        currentCount: count,
        availableSeats,
      });
    }

    return candidates.sort((a, b) => b.availableSeats - a.availableSeats);
  }

  /**
   * 통학 변경 신청 생성 (학부모, 담임, 데스크, 관리자)
   */
  async createRequest(callingUser: User, data: {
    studentId: number;
    type: ChangeRequestType;
    targetDate?: string;
    startDate?: string;
    endDate?: string;
    targetTime?: string;
    direction?: string;
    reason?: string;
    newAddress?: string;
    newLatitude?: number;
    newLongitude?: number;
    targetVehicleId?: number;
    message?: string;
    address?: string;
    latitude?: number;
    longitude?: number;
    roomId?: number;
  }) {
    const student = await this.studentRepo.findOne({
      where: { id: data.studentId },
      relations: { academy: true, parentUser: true, assignedVehicle: true, assignedDepartureVehicle: true },
    });
    if (!student) throw new NotFoundException('원아를 찾을 수 없습니다.');

    const academyId = student.academy?.id || callingUser.academyId;
    if (!academyId) throw new BadRequestException('기관 정보가 누락되었습니다.');

    // 권한 검증
    if (callingUser.role === UserRole.PARENT) {
      const isParent = student.parentUser?.id === callingUser.id || student.parentUser?.email === callingUser.email;
      if (!isParent) {
        throw new ForbiddenException('본인의 자녀에 대해서만 통학 변경을 신청할 수 있습니다.');
      }
    } else if (callingUser.role === UserRole.HOMEROOM_TEACHER) {
      const studentClass = getStudentClassName(student);
      if (!isSameClass(studentClass, callingUser.assignedClass)) {
        throw new ForbiddenException('본인 담당 반 원아에 대해서만 신청할 수 있습니다.');
      }
    }

    const targetDate = data.targetDate && isValidDateString(data.targetDate) ? data.targetDate : kstDateString();
    const type = data.type || ChangeRequestType.CHANGE_LOCATION;
    let direction = data.direction || RequestDirection.ALL;
    if (direction === 'BOARDING' || direction === 'GOTO') direction = RequestDirection.MORNING;
    else if (direction === 'ALIGHTING' || direction === 'GOHOME') direction = RequestDirection.AFTERNOON;
    // 담임교사는 하원(AFTERNOON) 변경·결재만 신청 가능 (등원은 출석부로 관리)
    if (callingUser.role === UserRole.HOMEROOM_TEACHER) {
      direction = RequestDirection.AFTERNOON;
    }
    const reason = (data.reason || data.message || '').trim();

    let newAddress = data.newAddress || data.address || undefined;
    let newLatitude = data.newLatitude ?? data.latitude ?? undefined;
    let newLongitude = data.newLongitude ?? data.longitude ?? undefined;

    // 일일 탑승 또는 위치 변경 신청 시 좌표가 없으면 도로명 주소 지오코딩 수행
    if ((!newLatitude || !newLongitude) && (newAddress || student.address)) {
      const targetAddr = newAddress || student.address;
      if (this.routingService && targetAddr) {
        try {
          const geo = await this.routingService.geocodeAddress(targetAddr);
          if (geo && geo.lat && geo.lng) {
            newLatitude = geo.lat;
            newLongitude = geo.lng;
          }
        } catch (_) {}
      }
    }

    if ((!newLatitude || !newLongitude) && student.latitude && student.longitude) {
      newLatitude = student.latitude;
      newLongitude = student.longitude;
    }

    if (!newAddress && (type === ChangeRequestType.ONE_TIME_BOARDING || type === ChangeRequestType.CHANGE_LOCATION)) {
      newAddress = student.boardingLocation || student.address || undefined;
    }

    let targetVehicle: Vehicle | null = null;
    let isCapacityExceeded = false;
    let candidateVehicles: any[] = [];

    // 1) 명시적 targetVehicleId가 지정된 경우
    let targetVehicleId = data.targetVehicleId;

    // 2) 미지정 시, 일일 탑승(ONE_TIME_BOARDING) 또는 위치 변경(CHANGE_LOCATION) 또는 학생 미배정 시 해당 좌표 근처 구역 차량 자동 탐색
    if (!targetVehicleId && (type === ChangeRequestType.ONE_TIME_BOARDING || type === ChangeRequestType.CHANGE_LOCATION || !student.assignedVehicle)) {
      if (newLatitude && newLongitude && academyId) {
        targetVehicle = await this.findBestVehicleForPoint(academyId, Number(newLatitude), Number(newLongitude));
        if (targetVehicle) {
          targetVehicleId = targetVehicle.id;
        }
      }
    }

    // 3) 그래도 없으면 기존 배정 차량 사용
    if (!targetVehicleId && student.assignedVehicle?.id) {
      targetVehicleId = student.assignedVehicle.id;
    }

    if (targetVehicleId && !targetVehicle) {
      targetVehicle = await this.vehicleRepo.findOne({
        where: { id: targetVehicleId },
        relations: { teacherUser: true, driverUser: true },
      });
    }

    if (targetVehicle) {
      const currentCount = await this.getVehiclePassengerCount(targetVehicle.id, targetDate);
      const capacity = targetVehicle.capacity || 25;
      if (currentCount >= capacity) {
        isCapacityExceeded = true;
        candidateVehicles = await this.getVehicleCapacityCandidates(academyId, targetDate, targetVehicle.id);
      }
    }

    const academy = await this.academyRepo.findOne({ where: { id: academyId } });

    const req = this.approvalRepo.create({
      type,
      requester: callingUser,
      requesterRole: callingUser.role,
      student,
      targetDate,
      targetTime: data.targetTime || undefined,
      direction,
      reason,
      status: ApprovalStatus.PENDING,
      newAddress,
      newLatitude,
      newLongitude,
      address: newAddress,
      latitude: newLatitude,
      longitude: newLongitude,
      targetVehicle: targetVehicle || undefined,
      isCapacityExceeded,
      academy: academy || undefined,
      startDate: data.startDate || targetDate,
      endDate: data.endDate || targetDate,
    });

    const saved = await this.approvalRepo.save(req);

    // 기관 관리자 및 데스크 직원 알림 생성
    const typeKr = typeToKorean(type);
    const noti = this.notificationRepo.create({
      recipient: undefined,
      recipientRole: 'ACADEMY_ADMIN',
      type: 'APPROVAL_REQUEST',
      approvalRequest: saved,
      academy: academy || undefined,
      message: `[신규 신청] ${student.adminDisplayName || student.name} 원아의 ${typeKr} 신청이 접수되었습니다. (적용일: ${targetDate}${targetVehicle ? `, 배정차량: ${targetVehicle.busNumber}` : ''})`,
    });
    await this.notificationRepo.save(noti);

    // 중복 알림 방지: 아래 통합 알림 발송(관리자 + 담임/차량교사)에서 1회만 전송
    // 소켓 브로드캐스트 (해당 유치원 관리자 방, 교직원 방, 배정 차량 방)
    if (this.locationGateway) {
      this.locationGateway.broadcastChangeRequestCreated(academyId, {
        id: saved.id,
        type: saved.type,
        typeKr,
        studentId: student.id,
        studentName: student.adminDisplayName || student.name,
        targetDate,
        direction,
        isCapacityExceeded,
        candidateVehicles,
        vehicleId: targetVehicle?.id,
        targetVehicleId: targetVehicle?.id,
        busNumber: targetVehicle?.busNumber,
        newAddress,
        newLatitude,
        newLongitude,
        latitude: newLatitude,
        longitude: newLongitude,
      });
    }

    // 대화방(지정된 채팅방 또는 1:1 대화방)에 결재 카드 메시지 등록 및 실시간 브로드캐스트
    let chatMessage: any = null;
    if (this.chatService) {
      try {
        chatMessage = await this.chatService.postApprovalRequestToChat(
          saved,
          callingUser,
          targetVehicle,
          data.roomId ? Number(data.roomId) : undefined,
        );
      } catch (chatErr) {
        console.error('[ApprovalService] postApprovalRequestToChat error:', chatErr);
      }
    }

    if (this.chatService && academyId) {
      const studentClass = getStudentClassName(student) || undefined;
      // 셔틀 탑승·픽업 관련 신청(일회성 탑승, 셔틀 미이용, 위치 변경, 픽업, 개별하원)은
      // 담임교사가 아니라 그 원아가 타는 차량의 차량교사가 받는다. 결석·지각은 지금처럼 담임교사.
      const isShuttleRequest = SHUTTLE_REQUEST_TYPES.has(type);
      const whereConditions: any[] = [{ academy: { id: academyId }, role: UserRole.ACADEMY_ADMIN }];
      if (studentClass && !isShuttleRequest) {
        whereConditions.push({ academy: { id: academyId }, assignedClass: studentClass, role: UserRole.HOMEROOM_TEACHER });
      }
      Promise.all([
        this.userRepo.find({ where: whereConditions }),
        (isShuttleRequest || type === ChangeRequestType.ABSENCE)
          ? this.getVehicleStaffIds([targetVehicle?.id, student.assignedVehicle?.id, student.assignedDepartureVehicle?.id])
          : Promise.resolve([] as number[]),
      ]).then(([users, vehicleStaffIds]) => {
        const ids = Array.from(new Set([...users.map((u) => u.id), ...vehicleStaffIds])).filter(id => id !== callingUser?.id);
        if (ids.length > 0) {
          this.chatService?.sendSystemNotificationToUsers(
            ids,
            '통학 변동 신청 접수',
            `[신규 신청] ${student.adminDisplayName || student.name} 원아의 ${typeKr} 신청이 접수되었습니다. (적용일: ${targetDate}${targetVehicle ? `, 배정차량: ${targetVehicle.busNumber}` : ''}${newAddress ? `, 위치: ${newAddress}` : ''})`,
            { type: 'change_request', metadata: { requestId: saved.id, vehicleId: targetVehicle?.id } }
          ).catch(() => {});
        }
      }).catch(() => {});
    }

    return {
      success: true,
      message: `${typeKr} 신청이 성공적으로 접수되었습니다. 담당 차량선생님의 승인 후 최종 반영됩니다.`,
      request: saved,
      chatMessage,
      candidateVehicles,
    };
  }

  /**
   * 차량들의 알림 받을 직원 id: 차량교사. 차량교사가 없으면 그 차량 기사. (teacherOnly=true 면 차량교사만)
   */
  private async getVehicleStaffIds(vehicleIds: Array<number | undefined | null>, teacherOnly = false): Promise<number[]> {
    const ids = Array.from(new Set(vehicleIds.filter((v): v is number => typeof v === 'number')));
    if (ids.length === 0) return [];
    const vehicles = await this.vehicleRepo.find({
      where: { id: In(ids) },
      relations: { teacherUser: true, driverUser: true },
    });
    const result = new Set<number>();
    for (const v of vehicles) {
      if (v.teacherUser?.id) result.add(v.teacherUser.id);
      else if (!teacherOnly && v.driverUser?.id) result.add(v.driverUser.id);
    }
    return Array.from(result);
  }

  /**
   * 내가 신청한 통학 변경 목록 (학부모, 담임, 본인 신청 건)
   */
  async getMyRequests(callingUser: User) {
    const qb = this.approvalRepo.createQueryBuilder('req')
      .leftJoinAndSelect('req.student', 'student')
      .leftJoinAndSelect('req.requester', 'requester')
      .leftJoinAndSelect('req.targetVehicle', 'targetVehicle')
      .leftJoinAndSelect('req.processedBy', 'processedBy')
      .orderBy('req.createdAt', 'DESC');

    if (callingUser.role === UserRole.PARENT) {
      qb.where('(req.requesterId = :uid OR student.parentUserId = :uid)', { uid: callingUser.id });
    } else if (callingUser.role === UserRole.HOMEROOM_TEACHER && callingUser.assignedClass) {
      qb.where('req.requesterId = :uid', { uid: callingUser.id });
    } else {
      qb.where('req.requesterId = :uid', { uid: callingUser.id });
    }

    const list = await qb.getMany();
    return list.map(r => ({
      ...r,
      typeKr: typeToKorean(r.type),
      studentName: r.student?.adminDisplayName || r.student?.name,
      targetAddress: r.newAddress || r.address || undefined,
    }));
  }

  /**
   * 담임교사용: 자기 반 학생들의 통학 변경 현황 (scope='month' | 'all' 지원하여 일정·일지 및 결재 히스토리에서도 403 없이 조회)
   */
  async getClassTodayRequests(callingUser: User, scope: string = 'today') {
    const today = kstDateString();
    const assignedClass = callingUser.assignedClass;
    const academyId = callingUser.academyId || (callingUser as any).academy?.id;
    if (!academyId) {
      return {
        today,
        assignedClass: assignedClass || '전체',
        summary: { total: 0, approved: 0, pending: 0, rejected: 0, absence: 0, individualDismissal: 0, lateness: 0, pickup: 0, noShuttle: 0, oneTimeBoarding: 0 },
        requests: [],
      };
    }

    const qb = this.approvalRepo.createQueryBuilder('req')
      .leftJoinAndSelect('req.student', 'student')
      .leftJoinAndSelect('student.assignedVehicle', 'studentAssignedVehicle')
      .leftJoinAndSelect('student.assignedDepartureVehicle', 'studentDepVehicle')
      .leftJoinAndSelect('req.requester', 'requester')
      .leftJoinAndSelect('req.processedBy', 'processedBy')
      .leftJoinAndSelect('req.targetVehicle', 'targetVehicle')
      .where('(req.academyId = :academyId OR student.academyId = :academyId)', { academyId })
      .orderBy('req.createdAt', 'DESC');

    if (scope !== 'all' && scope !== 'month') {
      qb.andWhere('req.targetDate = :today', { today });
    } else if (scope === 'month') {
      const fromDt = new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10);
      qb.andWhere('req.targetDate >= :fromDt', { fromDt });
    }

    const allRequests = await qb.getMany();

    // 담당 반 또는 차량교사 담당 차량 기준 필터링
    let shuttleVehicleId: number | null = null;
    if (!assignedClass && callingUser.role === UserRole.SHUTTLE_TEACHER) {
      const assignedVeh = await this.vehicleRepo.findOne({
        where: { teacherUser: { id: callingUser.id } },
      });
      shuttleVehicleId = assignedVeh?.id ?? null;
    }

    const classRequests = allRequests.filter(r => {
      if (assignedClass) {
        const sClass = getStudentClassName(r.student);
        return isSameClass(sClass, assignedClass);
      }
      if (shuttleVehicleId) {
        return (
          Number(r.targetVehicle?.id) === shuttleVehicleId ||
          Number(r.student?.assignedVehicle?.id) === shuttleVehicleId ||
          Number(r.student?.assignedDepartureVehicle?.id) === shuttleVehicleId
        );
      }
      return false;
    });

    const summary = {
      total: classRequests.length,
      approved: classRequests.filter(r => r.status === ApprovalStatus.APPROVED).length,
      pending: classRequests.filter(r => r.status === ApprovalStatus.PENDING).length,
      rejected: classRequests.filter(r => r.status === ApprovalStatus.REJECTED).length,
      absence: classRequests.filter(r => r.type === ChangeRequestType.ABSENCE).length,
      individualDismissal: classRequests.filter(r => r.type === ChangeRequestType.INDIVIDUAL_DISMISSAL).length,
      lateness: classRequests.filter(r => r.type === ChangeRequestType.LATENESS).length,
      pickup: classRequests.filter(r => r.type === ChangeRequestType.PICKUP).length,
      noShuttle: classRequests.filter(r => r.type === ChangeRequestType.NO_SHUTTLE).length,
      oneTimeBoarding: classRequests.filter(r => r.type === ChangeRequestType.ONE_TIME_BOARDING).length,
    };

    return {
      today,
      assignedClass: assignedClass || '전체',
      summary,
      requests: classRequests.map(r => ({
        ...r,
        typeKr: typeToKorean(r.type),
        studentName: r.student?.adminDisplayName || r.student?.name,
        busNumber: r.targetVehicle?.busNumber || r.student?.assignedDepartureVehicle?.busNumber || r.student?.assignedVehicle?.busNumber || '',
        targetAddress: r.newAddress || r.address || undefined,
      })),
    };
  }

  /**
   * 관리자 신청함 목록 (대기 우선, 정원 초과 시 대체 후보 포함)
   */
  async getAdminRequests(callingUser: User, statusFilter?: ApprovalStatus, targetAcademyId?: number) {
    const allowed = [UserRole.ACADEMY_ADMIN, UserRole.SUPER_ADMIN, UserRole.DESK_STAFF];
    if (!allowed.includes(callingUser.role as UserRole)) {
      throw new ForbiddenException('기관 관리자 또는 데스크 직원만 신청함을 조회할 수 있습니다.');
    }

    const academyId = callingUser.role === UserRole.SUPER_ADMIN
      ? (targetAcademyId || callingUser.academyId)
      : callingUser.academyId;
    const qb = this.approvalRepo.createQueryBuilder('req')
      .leftJoinAndSelect('req.student', 'student')
      .leftJoinAndSelect('student.assignedVehicle', 'assignedVehicle')
      .leftJoinAndSelect('req.requester', 'requester')
      .leftJoinAndSelect('req.targetVehicle', 'targetVehicle')
      .leftJoinAndSelect('req.processedBy', 'processedBy');

    if (academyId) {
      qb.where('(req.academyId = :academyId OR student.academyId = :academyId)', { academyId });
    } else {
      qb.where('1 = 0');
    }

    if (statusFilter) {
      qb.andWhere('req.status = :st', { st: statusFilter });
    }

    qb.orderBy(`CASE WHEN req.status = '${ApprovalStatus.PENDING}' THEN 0 ELSE 1 END`, 'ASC')
      .addOrderBy('req.createdAt', 'DESC');

    const list = await qb.getMany();

    const result = [];
    for (const r of list) {
      let candidates: any[] = [];
      if (r.status === ApprovalStatus.PENDING && (r.isCapacityExceeded || r.targetVehicle)) {
        const vId = r.targetVehicle?.id || r.student?.assignedVehicle?.id;
        const targetDate = r.targetDate || kstDateString();
        const aId = r.academy?.id || academyId || 0;
        if (aId > 0) {
          candidates = await this.getVehicleCapacityCandidates(aId, targetDate, vId);
        }
      }

      result.push({
        ...r,
        typeKr: typeToKorean(r.type),
        studentName: r.student?.adminDisplayName || r.student?.name,
        studentClass: r.student ? getStudentClassName(r.student) : '',
        candidateVehicles: candidates,
        targetAddress: r.newAddress || r.address || undefined,
      });
    }

    return result;
  }

  /**
   * 승인 또는 반려 처리 (관리자/데스크 전용)
   */
  async hasTodayBoarding(studentId: number, targetDate: string): Promise<boolean> {
    const req = await this.approvalRepo.findOne({
      where: {
        student: { id: studentId },
        targetDate,
        type: ChangeRequestType.ONE_TIME_BOARDING,
        status: ApprovalStatus.APPROVED,
      },
    });
    if (req) return true;
    const ov = await this.overrideRepo.findOne({
      where: {
        student: { id: studentId },
        startDate: targetDate,
        overrideType: OverrideType.ONE_TIME_BOARDING,
      },
    });
    return !!ov;
  }

  async hasTodayAbsence(studentId: number, targetDate: string): Promise<boolean> {
    const req = await this.approvalRepo.findOne({
      where: {
        student: { id: studentId },
        targetDate,
        type: ChangeRequestType.ABSENCE,
        status: In([ApprovalStatus.PENDING, ApprovalStatus.APPROVED]),
      },
    });
    if (req) return true;
    const ov = await this.overrideRepo.findOne({
      where: {
        student: { id: studentId },
        startDate: LessThanOrEqual(targetDate),
        endDate: MoreThanOrEqual(targetDate),
        overrideType: OverrideType.ABSENCE,
      },
    });
    return !!ov;
  }

  async cancelTodayAbsence(callingUser: User, studentId?: number, requestId?: number) {
    let targetReq: ApprovalRequest | null = null;
    if (requestId) {
      targetReq = await this.approvalRepo.findOne({
        where: { id: requestId },
        relations: { student: { parentUser: true, assignedVehicle: true, academy: true } },
      });
      if (targetReq?.student && !studentId) {
        studentId = targetReq.student.id;
      }
    }

    if (!studentId) throw new BadRequestException('원아를 찾을 수 없습니다.');

    const student = await this.studentRepo.findOne({
      where: { id: studentId },
      relations: { parentUser: true, assignedVehicle: true, academy: true },
    });
    if (!student) throw new NotFoundException('원아를 찾을 수 없습니다.');

    if (callingUser.role === UserRole.PARENT) {
      const isParent = student.parentUser?.id === callingUser.id || student.parentUser?.email === callingUser.email;
      if (!isParent) {
        throw new ForbiddenException('본인의 자녀에 대해서만 결석 신청을 취소할 수 있습니다.');
      }
    }

    const todayStr = kstDateString();

    const requests = requestId
      ? await this.approvalRepo.find({ where: { id: requestId, student: { id: student.id } } })
      : await this.approvalRepo.find({
          where: [
            { student: { id: student.id }, targetDate: todayStr, type: ChangeRequestType.ABSENCE, status: In([ApprovalStatus.PENDING, ApprovalStatus.APPROVED]) },
            { student: { id: student.id }, startDate: LessThanOrEqual(todayStr), endDate: MoreThanOrEqual(todayStr), type: ChangeRequestType.ABSENCE, status: In([ApprovalStatus.PENDING, ApprovalStatus.APPROVED]) },
          ],
        });

    for (const req of requests) {
      if (this.chatService) {
        try {
          await this.chatService.syncPaymentRequestDecision(req.id, 'CANCELLED', callingUser.name || callingUser.email);
        } catch (_) {}
      }
      await this.overrideRepo.delete({ approvalRequest: { id: req.id } });
      try {
        await this.approvalRepo.remove(req);
      } catch (_) {
        req.status = 'CANCELLED' as any;
        req.rejectionReason = '결석 신청 취소';
        await this.approvalRepo.save(req);
      }
    }

    if (!requestId) {
      await this.overrideRepo.createQueryBuilder()
        .delete()
        .from(ScheduleOverride)
        .where('"studentId" = :stId', { stId: student.id })
        .andWhere('"overrideType" = :ovType', { ovType: OverrideType.ABSENCE })
        .andWhere('"startDate" <= :today AND "endDate" >= :today', { today: todayStr })
        .execute();
    }

    // Student raw 결석 데이터 롤백
    let rawObj: any = {};
    try {
      rawObj = typeof student.raw === 'string' ? JSON.parse(student.raw) : (student.raw || {});
    } catch (_) { rawObj = {}; }
    if (rawObj && typeof rawObj === 'object') {
      delete rawObj['결석'];
      delete rawObj.attendanceStatus;
      delete rawObj.attendanceMemo;
      student.raw = rawObj;
    }

    student.boardStatus = 'WAITING';
    await this.studentRepo.save(student);

    const academyId = student.academy?.id || callingUser.academyId;
    if (academyId && this.locationGateway) {
      this.locationGateway.broadcastChangeRequestCancelled(academyId, {
        studentId: student.id,
        requestId: requestId,
        studentName: student.adminDisplayName || student.name,
        boardStatus: 'WAITING',
        isNotRiding: false,
      });
      this.locationGateway.broadcastChildBoardStatus({
        studentId: student.id,
        studentName: student.adminDisplayName || student.name,
        boardStatus: 'WAITING',
        parentUserId: student.parentUser?.id,
        studentUserId: student.studentUser?.id,
      });
    }

    return {
      success: true,
      message: '결석 신청이 정상적으로 취소되었습니다. 오늘 정상 통학합니다.',
    };
  }

  async cancelTodayBoarding(callingUser: User, studentId?: number, requestId?: number) {
    let targetReq: ApprovalRequest | null = null;
    if (requestId) {
      targetReq = await this.approvalRepo.findOne({
        where: { id: requestId },
        relations: { student: { parentUser: true, assignedVehicle: true, academy: true } },
      });
      if (targetReq?.student && !studentId) {
        studentId = targetReq.student.id;
      }
    }

    if (!studentId) throw new BadRequestException('원아를 찾을 수 없습니다.');

    const student = await this.studentRepo.findOne({
      where: { id: studentId },
      relations: { parentUser: true, assignedVehicle: true, academy: true },
    });
    if (!student) throw new NotFoundException('원아를 찾을 수 없습니다.');

    if (callingUser.role === UserRole.PARENT) {
      const isParent = student.parentUser?.id === callingUser.id || student.parentUser?.email === callingUser.email;
      if (!isParent) {
        throw new ForbiddenException('본인의 자녀에 대해서만 신청을 취소할 수 있습니다.');
      }
    }

    const todayStr = kstDateString();

    const targetTypes = [
      ChangeRequestType.ONE_TIME_BOARDING,
      ChangeRequestType.CHANGE_LOCATION,
    ];
    const targetOverrideTypes = [
      OverrideType.ONE_TIME_BOARDING,
      OverrideType.CHANGE_LOCATION,
    ];

    const requests = requestId
      ? await this.approvalRepo.find({ where: { id: requestId, student: { id: student.id } } })
      : await this.approvalRepo.find({
          where: [
            { student: { id: student.id }, targetDate: todayStr, type: In(targetTypes), status: In([ApprovalStatus.PENDING, ApprovalStatus.APPROVED]) },
            { student: { id: student.id }, startDate: LessThanOrEqual(todayStr), endDate: MoreThanOrEqual(todayStr), type: In(targetTypes), status: In([ApprovalStatus.PENDING, ApprovalStatus.APPROVED]) },
          ],
        });

    const cancelledTypes = new Set<string>(requests.map(r => r.type));
    const cancelledToday = !requestId || requests.some(r => (r.targetDate || r.startDate) === todayStr);

    for (const req of requests) {
      if (this.chatService) {
        try {
          await this.chatService.syncPaymentRequestDecision(req.id, 'CANCELLED', callingUser.name || callingUser.email);
        } catch (_) {}
      }
      await this.overrideRepo.delete({ approvalRequest: { id: req.id } });
      try {
        await this.approvalRepo.remove(req);
      } catch (_) {
        req.status = 'CANCELLED' as any;
        req.rejectionReason = '관리자 승인 취소';
        await this.approvalRepo.save(req);
      }
    }

    if (!requestId) {
      await this.overrideRepo.createQueryBuilder()
        .delete()
        .from(ScheduleOverride)
        .where('"studentId" = :stId', { stId: student.id })
        .andWhere('"overrideType" IN (:...types)', { types: targetOverrideTypes })
        .andWhere('"startDate" <= :today AND "endDate" >= :today', { today: todayStr })
        .execute();
    }

    // Student raw 임시 탑승 메타데이터 롤백 (원래 정규 탑승 원아의 차량/시간표는 절대 훼손하지 않음)
    let rawObj: any = {};
    try {
      rawObj = typeof student.raw === 'string' ? JSON.parse(student.raw) : (student.raw || {});
    } catch (_) { rawObj = {}; }
    if (!rawObj || typeof rawObj !== 'object') rawObj = {};

    const wasOneTimeBoarding = cancelledTypes.has(ChangeRequestType.ONE_TIME_BOARDING) || Boolean(rawObj.isTemporaryRide);

    if (cancelledToday && wasOneTimeBoarding) {
      delete rawObj.isTemporaryRide;
      delete rawObj.temporaryRideDate;
      delete rawObj.rideType;
      delete rawObj.isTemporaryLocation;
      delete rawObj.tempRide;
      delete rawObj['일일탑승지'];
      delete rawObj['임시탑승'];
      delete rawObj['변동사유'];
      delete rawObj['사유'];
      delete rawObj['oneTimeType'];
      delete rawObj['isOneTimeRide'];
      delete rawObj['approvalStatus'];
      delete rawObj['paymentStatus'];
      delete rawObj['dailyBoardingLocation'];
      delete rawObj['dailyDropoffLocation'];

      if (rawObj.originalIsNotRiding !== undefined) {
        student.isNotRiding = Boolean(rawObj.originalIsNotRiding);
        delete rawObj.originalIsNotRiding;
      } else if (cancelledTypes.has(ChangeRequestType.ONE_TIME_BOARDING) && !student.assignedVehicle) {
        student.isNotRiding = true;
      }

      if (rawObj.originalBoardingLocation !== undefined) {
        student.boardingLocation = rawObj.originalBoardingLocation;
        delete rawObj.originalBoardingLocation;
      }
      if (rawObj.originalLatitude !== undefined && rawObj.originalLatitude !== null) {
        student.latitude = Number(rawObj.originalLatitude);
        delete rawObj.originalLatitude;
      }
      if (rawObj.originalLongitude !== undefined && rawObj.originalLongitude !== null) {
        student.longitude = Number(rawObj.originalLongitude);
        delete rawObj.originalLongitude;
      }
      if (rawObj.originalAddress !== undefined && rawObj.originalAddress !== null) {
        student.address = rawObj.originalAddress;
        delete rawObj.originalAddress;
      }
      if (rawObj.originalAssignedVehicleId !== undefined) {
        student.assignedVehicle = rawObj.originalAssignedVehicleId ? ({ id: rawObj.originalAssignedVehicleId } as any) : null;
        delete rawObj.originalAssignedVehicleId;
      }

      if (student.isNotRiding) {
        student.assignedVehicle = null;
        student.assignedDepartureVehicle = null;
        student.boardStatus = 'SELF_PICKUP';
      } else {
        student.boardStatus = 'WAITING';
      }
    } else if (cancelledToday) {
      // ABSENCE / PICKUP / LATENESS / CHANGE_LOCATION 등의 당일 취소는 영구 차량 배정 유지
      delete rawObj.isTemporaryLocation;
      delete rawObj['일일탑승지'];
      if (student.boardStatus === 'ABSENT') {
        student.boardStatus = student.isNotRiding ? 'SELF_PICKUP' : 'WAITING';
      }
    }

    student.raw = rawObj;
    await this.studentRepo.save(student);

    const academyId = student.academy?.id || callingUser.academyId;
    if (academyId && this.locationGateway) {
      this.locationGateway.broadcastChangeRequestCancelled(academyId, {
        studentId: student.id,
        requestId: requestId,
        studentName: student.adminDisplayName || student.name,
        boardStatus: student.boardStatus || 'SELF_PICKUP',
        isNotRiding: student.isNotRiding,
      });
      this.locationGateway.broadcastChildBoardStatus({
        studentId: student.id,
        studentName: student.adminDisplayName || student.name,
        boardStatus: student.boardStatus || 'SELF_PICKUP',
        parentUserId: student.parentUser?.id,
        studentUserId: student.studentUser?.id,
      });
    }

    return {
      success: true,
      message: '금일 신청한 일일 탑승 신청이 취소되었습니다. 미탑승 상태로 복구되었습니다.',
    };
  }

  async decideRequest(
    callingUser: User,
    requestId: number,
    decision: ApprovalStatus,
    rejectionReason?: string,
  ) {
    const allowed = [UserRole.ACADEMY_ADMIN, UserRole.SUPER_ADMIN, UserRole.DESK_STAFF, UserRole.SHUTTLE_TEACHER, UserRole.TEACHER, UserRole.HOMEROOM_TEACHER];
    if (!allowed.includes(callingUser.role as UserRole)) {
      throw new ForbiddenException('담당 교직원 또는 기관 관리자만 신청을 처리할 수 있습니다.');
    }

    const req = await this.approvalRepo.findOne({
      where: { id: requestId },
      relations: {
        student: { academy: true, parentUser: true, assignedVehicle: { driverUser: true } },
        targetVehicle: { driverUser: true },
        requester: true,
        academy: true,
      },
    });

    if (!req) throw new NotFoundException('신청 정보를 찾을 수 없습니다.');

    const targetAcademyId = req.academy?.id || req.student?.academy?.id;
    if (
      callingUser.role !== UserRole.SUPER_ADMIN &&
      callingUser.academyId &&
      targetAcademyId &&
      Number(callingUser.academyId) !== Number(targetAcademyId)
    ) {
      throw new ForbiddenException('타 기관의 통학 신청은 처리할 수 없습니다.');
    }

    if (req.status !== ApprovalStatus.PENDING) {
      throw new BadRequestException('이미 처리된 신청입니다.');
    }

    if (decision === ApprovalStatus.REJECTED && (!rejectionReason || !rejectionReason.trim())) {
      throw new BadRequestException('반려 시에는 반려 사유를 반드시 입력해야 합니다.');
    }

    const targetDate = req.targetDate || req.startDate || kstDateString();
    const student = req.student;
    const academyId = callingUser.role === UserRole.SUPER_ADMIN
      ? (targetAcademyId || callingUser.academyId)
      : callingUser.academyId;

    req.status = decision;
    req.processedBy = callingUser;
    req.processedAt = new Date();
    if (decision === ApprovalStatus.REJECTED) {
      req.rejectionReason = rejectionReason!.trim();
      if (req.type === ChangeRequestType.ONE_TIME_BOARDING && student) {
        await this.overrideRepo.delete({ approvalRequest: { id: req.id } }).catch(() => {});
        let rawObj = student.raw;
        if (typeof rawObj === 'string') {
          try { rawObj = JSON.parse(rawObj); } catch(e) { rawObj = {}; }
        }
        if (rawObj && typeof rawObj === 'object') {
          delete rawObj.isTemporaryRide;
          delete rawObj.temporaryRideDate;
          delete rawObj.rideType;
          delete rawObj.isTemporaryLocation;
          delete rawObj.tempRide;
          delete rawObj['일일탑승지'];
          delete rawObj['임시탑승'];
          student.raw = rawObj;
        }
        await this.studentRepo.save(student).catch(() => {});
      }
    }
    await this.approvalRepo.save(req);

    // 승인인 경우 ScheduleOverride 및 당일 명단 반영
    if (decision === ApprovalStatus.APPROVED) {
      if (student?.id) {
        await this.approvalRepo.createQueryBuilder()
          .update(ApprovalRequest)
          .set({ status: ApprovalStatus.REJECTED, rejectionReason: '새로운 신청 승인으로 인한 대체' })
          .where('"studentId" = :stId AND "targetDate" = :tDate AND status = :pendingStatus AND id != :currentId', {
            stId: student.id,
            tDate: targetDate,
            pendingStatus: ApprovalStatus.PENDING,
            currentId: req.id,
          })
          .execute().catch(() => {});
      }
      const overrideType = mapToOverrideType(req.type);

      let resolvedVehicleId = req.targetVehicle?.id;
      if (!resolvedVehicleId && (overrideType === OverrideType.CHANGE_LOCATION || overrideType === OverrideType.ONE_TIME_BOARDING)) {
        if (student?.assignedVehicle?.id) {
          resolvedVehicleId = student.assignedVehicle.id;
        } else if (academyId && (req.newLatitude ?? req.latitude) && (req.newLongitude ?? req.longitude)) {
          const bestV = await this.findBestVehicleForPoint(academyId, Number(req.newLatitude ?? req.latitude), Number(req.newLongitude ?? req.longitude));
          if (bestV) resolvedVehicleId = bestV.id;
        }
      }

      const override = this.overrideRepo.create({
        student,
        startDate: targetDate,
        endDate: targetDate,
        overrideType,
        direction: req.direction || RequestDirection.ALL,
        targetTime: req.targetTime || undefined,
        reason: req.reason || undefined,
        newAddress: req.newAddress || req.address || undefined,
        latitude: req.newLatitude ?? req.latitude ?? undefined,
        longitude: req.newLongitude ?? req.longitude ?? undefined,
        newVehicleId: resolvedVehicleId || undefined,
        approvalRequest: req,
      });
      await this.overrideRepo.save(override);

      // 당일 결석이면 student boardStatus 즉시 갱신, 반대로 탑승 승인이면 WAITING으로 복구 및 일일 탑승 플래그 반영
      let rawObj = student.raw;
      if (typeof rawObj === 'string') {
        try { rawObj = JSON.parse(rawObj); } catch(e) { rawObj = {}; }
      }
      if (!rawObj || typeof rawObj !== 'object') rawObj = {};

      if (req.type === ChangeRequestType.ABSENCE && targetDate === kstDateString()) {
        student.boardStatus = 'ABSENT';
        await this.studentRepo.save(student);
      } else if (targetDate === kstDateString()) {
        if (student.boardStatus === 'ABSENT' || overrideType === OverrideType.ONE_TIME_BOARDING) {
          student.boardStatus = 'WAITING';
        }
        if (overrideType === OverrideType.ONE_TIME_BOARDING) {
          if (rawObj.originalIsNotRiding === undefined) {
            rawObj.originalIsNotRiding = Boolean(student.isNotRiding);
          }
          if (rawObj.originalBoardingLocation === undefined) {
            rawObj.originalBoardingLocation = student.boardingLocation || null;
          }
          if (rawObj.originalAssignedVehicleId === undefined) {
            rawObj.originalAssignedVehicleId = student.assignedVehicle?.id || null;
          }
          student.isNotRiding = false;
          rawObj.isTemporaryRide = true;
          rawObj.temporaryRideDate = targetDate;
          rawObj.isTemporaryLocation = true;
          if (req.newAddress || req.address) {
            rawObj['일일탑승지'] = req.newAddress || req.address;
          }
          student.raw = rawObj;
        }
        await this.studentRepo.save(student);
      }

      // 위치 변동은 승인한 그 날짜에만 적용한다 (위의 ScheduleOverride).
      // 학생의 기본 탑승지·좌표와 정류장 목록은 바꾸지 않는다. 계속 바뀌는 위치는 원장님이 학생 정보에서 직접 고친다.
    }

    // 알림 생성
    const typeKr = typeToKorean(req.type);
    const decisionKr = decision === ApprovalStatus.APPROVED ? '승인' : '반려';
    const message = `[신청 ${decisionKr}] ${student.adminDisplayName || student.name} 원아의 ${typeKr} 신청이 ${decisionKr}되었습니다.${decision === ApprovalStatus.REJECTED ? ` (사유: ${rejectionReason})` : ''}`;

    // 1. 신청 학부모에게 알림 (설정 확인)
    const parentUser = student.parentUser || req.requester;
    if (parentUser && isNotificationEnabled(parentUser, 'change_request')) {
      const noti = this.notificationRepo.create({
        recipient: parentUser,
        recipientRole: 'PARENT',
        type: 'APPROVAL_RESULT',
        approvalRequest: req,
        message,
      });
      await this.notificationRepo.save(noti);

      if (this.chatService) {
        this.chatService.sendSystemNotificationToUser(
          parentUser.id,
          `통학 변동 신청 ${decisionKr}`,
          message,
          { type: 'change_request' }
        ).catch(() => {});
      }
    }

    // 2. 차량 기사 및 차량선생님 알림 (승인인 경우, 기사 알림 수신 설정 확인)
    const affectedVehicle = req.targetVehicle || student.assignedVehicle;
    if (decision === ApprovalStatus.APPROVED && affectedVehicle) {
      const driver = affectedVehicle.driverUser;
      if (!driver || isNotificationEnabled(driver, 'change_request')) {
        const vNoti = this.notificationRepo.create({
          vehicle: affectedVehicle,
          type: 'SCHEDULE_CHANGE',
          approvalRequest: req,
          message: `[운행 변동] ${student.adminDisplayName || student.name} (${targetDate} ${typeKr})`,
        });
        await this.notificationRepo.save(vNoti);

        if (this.chatService) {
          // 기사와 차량교사 모두에게 (기사가 없거나 차량교사만 있어도 빠지지 않게)
          const staffIds = new Set<number>();
          if (driver) staffIds.add(driver.id);
          const teacherIds = await this.getVehicleStaffIds([affectedVehicle.id], true);
          teacherIds.forEach((id) => staffIds.add(id));
          for (const staffId of staffIds) {
            this.chatService?.sendSystemNotificationToUser(
              staffId,
              '운행 변동 안내',
              `[운행 변동] ${student.adminDisplayName || student.name} (${targetDate} ${typeKr})`,
              { type: 'change_request' }
            ).catch(() => {});
          }
        }
      }
    }

    // (신청 결과는 위에서 신청 학부모와 차량 기사에게 개인 알림으로 이미 전달했다. 공지사항 채널로는 보내지 않는다.)

    // 소켓 브로드캐스트
    if (this.locationGateway && academyId) {
      this.locationGateway.broadcastChangeRequestDecided({
        academyId,
        vehicleId: affectedVehicle?.id,
        parentUserId: parentUser?.id,
        request: {
          id: req.id,
          decision,
          // 기사 앱(지도교사 모드)은 status/type 으로 승인 여부와 종류를 읽어 경로를 새로고침한다
          status: decision,
          type: req.type,
          typeKr,
          studentId: student.id,
          student: {
            id: student.id,
            name: student.name,
            adminDisplayName: student.adminDisplayName || student.name,
          },
          studentName: student.adminDisplayName || student.name,
          targetDate,
        },
      });
    }

    // 대화방 내 결재 카드 상태 실시간 동기화
    if (this.chatService) {
      try {
        await this.chatService.syncPaymentRequestDecision(req.id, decision, callingUser.name || callingUser.email);
      } catch (chatErr) {
        console.warn('[ApprovalService] syncPaymentRequestDecision error:', chatErr);
      }
    }

    return {
      success: true,
      message: `신청이 ${decisionKr} 처리되었습니다.`,
      request: req,
    };
  }

  /**
   * 통합 캘린더 조회 (휴업·방학·행사 + 승인된 변경 내역)
   */
  async getCalendar(
    callingUser: User,
    query: {
      year?: string;
      month?: string;
      startDate?: string;
      endDate?: string;
      date?: string;
      className?: string;
      vehicleId?: string;
      studentId?: string;
      search?: string;
      mode?: string;
      academyId?: string;
    },
  ) {
    let academyId = callingUser.role === UserRole.SUPER_ADMIN && query.academyId && !isNaN(Number(query.academyId))
      ? Number(query.academyId)
      : (callingUser.role === UserRole.SUPER_ADMIN ? null : callingUser.academyId);

    if (!academyId && callingUser.role === UserRole.PARENT) {
      const st = await this.studentRepo.findOne({
        where: [{ parentUser: { id: callingUser.id } }, { studentUser: { id: callingUser.id } }],
        relations: { academy: true },
      });
      if (st?.academy?.id) academyId = st.academy.id;
    } else if (!academyId && (callingUser.role === UserRole.DRIVER || callingUser.role === UserRole.SHUTTLE_TEACHER)) {
      const vh = await this.vehicleRepo.findOne({
        where: [{ driverUser: { id: callingUser.id } }, { teacherUser: { id: callingUser.id } }],
        relations: { academy: true },
      });
      if (vh?.academy?.id) academyId = vh.academy.id;
    }

    const todayStr = kstDateString();

    const now = new Date();
    const year = query.year ? parseInt(query.year, 10) : now.getFullYear();
    const month = query.month ? parseInt(query.month, 10) : now.getMonth() + 1;

    const isYmd = (v?: string) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
    const startDate = isYmd(query.startDate)
      ? query.startDate!
      : `${year}-${String(month).padStart(2, '0')}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = isYmd(query.endDate)
      ? query.endDate!
      : `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

    // 1. 기관/반 휴업 및 행사 조회
    const holidayQb = this.holidayRepo.createQueryBuilder('h')
      .where('h.startDate <= :endDate AND h.endDate >= :startDate', { startDate, endDate });

    if (academyId) {
      holidayQb.andWhere('h.academyId = :academyId', { academyId });
    } else {
      // 기관이 지정되지 않은 경우 다른 기관 일정이 누출되지 않도록 차단
      holidayQb.andWhere('1 = 0');
    }

    // 역할별 열람 범위 차등화:
    // 학부모: 기관 전체 + 자녀 반 행사만 (교직원 휴가 STAFF_LEAVE는 절대 열람 불가)
    // 차량선생님: 기관 전체 + 담당 반(있다면) 행사만
    // 담임교사: 기관 전체 + 자기 반 행사만
    // 원장/관리자: 모든 일정 반 구분 없이 전체 열람 (특정 반 선택 시 필터링)
    if (callingUser.role === UserRole.PARENT) {
      holidayQb.andWhere("h.type != 'STAFF_LEAVE'");
      const parentStudents = await this.studentRepo.find({
        where: [
          { parentUser: { id: callingUser.id } },
          { studentUser: { id: callingUser.id } },
        ],
      });
      const childClasses = Array.from(new Set(parentStudents.map(s => s.className).filter(Boolean)));
      if (childClasses.length > 0) {
        holidayQb.andWhere('(h.targetClass IS NULL OR h.targetClass IN (:...childClasses))', { childClasses });
      } else {
        holidayQb.andWhere('h.targetClass IS NULL');
      }
    } else if (callingUser.role === UserRole.HOMEROOM_TEACHER && callingUser.assignedClass) {
      holidayQb.andWhere('(h.targetClass IS NULL OR h.targetClass = :myClass)', { myClass: callingUser.assignedClass });
    } else if (callingUser.role === UserRole.TEACHER || callingUser.role === UserRole.SHUTTLE_TEACHER) {
      if (callingUser.assignedClass) {
        holidayQb.andWhere('(h.targetClass IS NULL OR h.targetClass = :myClass)', { myClass: callingUser.assignedClass });
      } else {
        holidayQb.andWhere('h.targetClass IS NULL');
      }
    } else if (query.className && query.className !== 'ALL') {
      holidayQb.andWhere('(h.targetClass IS NULL OR h.targetClass = :cName)', { cName: query.className });
    }

    const holidays = await holidayQb.getMany();

    // 2. 승인된 변경 내역 조회 (ScheduleOverride)
    const overrideQb = this.overrideRepo.createQueryBuilder('o')
      .leftJoinAndSelect('o.student', 'student')
      .leftJoinAndSelect('student.assignedVehicle', 'assignedVehicle')
      .where('o.startDate <= :endDate AND o.endDate >= :startDate', { startDate, endDate });

    if (academyId) {
      overrideQb.andWhere('student.academyId = :academyId', { academyId });
    } else {
      // 기관이 지정되지 않은 경우 다른 기관 결석/변동 내역이 누출되지 않도록 차단
      overrideQb.andWhere('1 = 0');
    }

    // 역할별 범위 제한:
    // 학부모: 자녀 관련 결석/변동만
    // 담임교사: 담당 반 학생들만
    // 차량선생님/기사: 담당 차량 또는 담당 학생들만
    // 원장/관리자: 전체 학생 (반별 필터 선택 시 해당 반만)
    if (callingUser.role === UserRole.PARENT) {
      overrideQb.andWhere('(student.parentUserId = :uid OR student.studentUserId = :uid)', {
        uid: callingUser.id,
      });
    } else if (callingUser.role === UserRole.HOMEROOM_TEACHER && callingUser.assignedClass) {
      overrideQb.andWhere('student.className = :myClass', { myClass: callingUser.assignedClass });
    } else if (callingUser.role === UserRole.DRIVER || callingUser.role === UserRole.SHUTTLE_TEACHER) {
      const vehicle = await this.vehicleRepo.findOne({
        where: callingUser.role === UserRole.DRIVER ? { driverUser: { id: callingUser.id } } : { teacherUser: { id: callingUser.id } },
      });
      if (vehicle) {
        overrideQb.andWhere('(student.assignedVehicleId = :vid OR o.newVehicleId = :vid)', { vid: vehicle.id });
      }
    } else if (query.className && query.className !== 'ALL') {
      overrideQb.andWhere('student.className = :cName', { cName: query.className });
    }

    if (query.vehicleId) {
      overrideQb.andWhere('(student.assignedVehicleId = :vId OR o.newVehicleId = :vId)', { vId: parseInt(query.vehicleId, 10) });
    }
    if (query.studentId) {
      overrideQb.andWhere('student.id = :sId', { sId: parseInt(query.studentId, 10) });
    }

    let overrides = await overrideQb.getMany();

    // 원장 결석/변동 학생 검색 (암호화된 phone 컬럼도 복호화된 JS 값으로 검색 지원)
    if (query.search && query.search.trim()) {
      const term = query.search.trim().toLowerCase();
      const termDigits = term.replace(/\D/g, '');
      overrides = overrides.filter(o => {
        const st = o.student;
        const phoneStr = String(st?.phone || '').toLowerCase();
        const phoneDigits = phoneStr.replace(/\D/g, '');
        return (
          String(st?.name || '').toLowerCase().includes(term) ||
          String(st?.adminDisplayName || '').toLowerCase().includes(term) ||
          String(st?.className || '').toLowerCase().includes(term) ||
          String(o.reason || '').toLowerCase().includes(term) ||
          phoneStr.includes(term) ||
          (termDigits.length >= 3 && phoneDigits.includes(termDigits))
        );
      });
    }

    // 개인정보 보호: 관리자, 담당 담임교사 외에는 전화번호/생년월일 마스킹
    const canViewSensitive =
      callingUser.role === UserRole.ACADEMY_ADMIN ||
      callingUser.role === UserRole.SUPER_ADMIN ||
      callingUser.role === UserRole.DESK_STAFF;

    const formattedOverrides = overrides.map(o => {
      const student = o.student;
      const isMyHomeroom = callingUser.role === UserRole.HOMEROOM_TEACHER && isSameClass(student.className, callingUser.assignedClass);
      const allowSensitive = canViewSensitive || isMyHomeroom;

      return {
        id: o.id,
        startDate: o.startDate,
        endDate: o.endDate,
        overrideType: o.overrideType,
        direction: o.direction,
        targetTime: o.targetTime,
        reason: o.reason,
        newAddress: o.newAddress,
        newVehicleId: o.newVehicleId,
        student: {
          id: student.id,
          name: student.adminDisplayName || student.name,
          className: student.className || getStudentClassName(student),
          assignedVehicle: student.assignedVehicle?.busNumber || null,
          phone: allowSensitive ? student.phone : null,
          birthDate: allowSensitive ? student.birthDate : null,
        },
      };
    });

    // 3. 통계 카운트 계산
    let pendingCount = 0;
    let todayNewCount = 0;
    let monthApprovedCount = overrides.length;

    if (canViewSensitive && academyId) {
      pendingCount = await this.approvalRepo.count({
        where: { academy: { id: academyId }, status: ApprovalStatus.PENDING },
      });
      todayNewCount = await this.approvalRepo.count({
        where: {
          academy: { id: academyId },
          createdAt: Between(new Date(todayStr + 'T00:00:00Z'), new Date(todayStr + 'T23:59:59Z')),
        },
      });
    }

    return {
      year,
      month,
      summary: {
        pendingCount,
        todayNewCount,
        monthApprovedCount,
      },
      holidays: holidays.map(h => ({
        id: h.id,
        type: h.type,
        title: h.title || h.reason || '일정',
        startDate: h.startDate,
        endDate: h.endDate,
        targetClass: h.targetClass,
        reason: h.reason,
      })),
      scheduleChanges: formattedOverrides,
    };
  }

  /**
   * 캘린더 일정/휴업 추가
   * 역할별 등록 권한:
   * - 원장/관리자: 학원/유치원 행사, 휴업일, 방학 등 전체 및 모든 반 일정 등록
   * - 담임교사: 학원/유치원 행사 일정, 휴업일, 담당 반 행사 일정 등록
   * - 교사(차량선생님): 반 행사 일정 등록
   */
  async createCalendarEvent(callingUser: User, data: {
    type: CalendarEventType;
    title: string;
    startDate: string;
    endDate: string;
    targetClass?: string;
    reason?: string;
    academyId?: number;
  }) {
    const isAdmin = [UserRole.ACADEMY_ADMIN, UserRole.SUPER_ADMIN, UserRole.DESK_STAFF].includes(callingUser.role as UserRole);
    const isHomeroom = callingUser.role === UserRole.HOMEROOM_TEACHER;
    const isTeacher = callingUser.role === UserRole.TEACHER || callingUser.role === UserRole.SHUTTLE_TEACHER;

    if (!isAdmin && !isHomeroom && !isTeacher) {
      throw new ForbiddenException('일정을 등록할 권한이 없습니다.');
    }

    if (isHomeroom && !isAdmin) {
      if (!callingUser.assignedClass) {
        throw new BadRequestException('담당 반이 배정된 후 반 일정을 등록할 수 있습니다.');
      }
      if (data.type === CalendarEventType.ACADEMY_HOLIDAY || data.type === CalendarEventType.VACATION) {
        throw new BadRequestException('담임교사는 원 전체 휴업일/방학을 등록할 수 없습니다. 반 일정을 등록해 주세요.');
      }
      data.targetClass = callingUser.assignedClass;
    }

    if (isTeacher && !isAdmin && !isHomeroom) {
      if (data.type !== CalendarEventType.EVENT && data.type !== CalendarEventType.CLASS_HOLIDAY) {
        throw new BadRequestException('교사는 반 행사 일정만 등록할 수 있습니다.');
      }
    }

    const academyId = callingUser.role === UserRole.SUPER_ADMIN
      ? (data.academyId || callingUser.academyId)
      : callingUser.academyId;
    if (!academyId) {
      throw new BadRequestException('일정을 등록할 대상 기관(academyId)이 지정되지 않았습니다.');
    }
    const academy = await this.academyRepo.findOne({ where: { id: academyId } });

    const holiday = this.holidayRepo.create({
      type: data.type || CalendarEventType.EVENT,
      title: data.title,
      startDate: data.startDate,
      endDate: data.endDate,
      targetClass: data.targetClass || undefined,
      reason: data.reason || data.title,
      academy: academy || undefined,
    });

    const saved = await this.holidayRepo.save(holiday);

    // 행사/휴업일 등록 시 공지사항 채널에 알림 메시지 발송 및 소켓 브로드캐스트
    try {
      const typeLabel =
        saved.type === CalendarEventType.ACADEMY_HOLIDAY || saved.type === CalendarEventType.CLASS_HOLIDAY
          ? '휴업일'
          : saved.type === CalendarEventType.VACATION
          ? '방학'
          : '학원/유치원 행사';
      const targetLabel = saved.targetClass ? `[${saved.targetClass}] ` : '[전체] ';
      const dateText = saved.startDate === saved.endDate ? saved.startDate : `${saved.startDate} ~ ${saved.endDate}`;
      const notiTitle = `${targetLabel}${typeLabel} 일정 등록 안내`;
      const notiContent = `${saved.title} (${dateText})${saved.reason ? ` - ${saved.reason}` : ''}`;

      await this.notifySystemNotification(
        academyId,
        'GENERAL',
        notiTitle,
        notiContent,
        {
          eventId: saved.id,
          type: saved.type,
          title: saved.title,
          startDate: saved.startDate,
          endDate: saved.endDate,
          targetClass: saved.targetClass,
        },
      );
    } catch (notiErr) {
      console.error('[createCalendarEvent] Notification dispatch error:', notiErr);
    }

    if (this.locationGateway && academyId) {
      this.locationGateway.broadcastRouteUpdated(academyId);
    }

    return { success: true, event: saved };
  }

  /**
   * 캘린더 일정/휴업 삭제
   */
  async deleteCalendarEvent(callingUser: User, eventId: number) {
    const allowed = [
      UserRole.ACADEMY_ADMIN,
      UserRole.SUPER_ADMIN,
      UserRole.DESK_STAFF,
      UserRole.HOMEROOM_TEACHER,
      UserRole.TEACHER,
      UserRole.SHUTTLE_TEACHER,
    ];
    if (!allowed.includes(callingUser.role as UserRole)) {
      throw new ForbiddenException('일정을 삭제할 수 있는 권한이 없습니다.');
    }

    const event = await this.holidayRepo.findOne({ where: { id: eventId }, relations: { academy: true } });
    if (!event) throw new NotFoundException('일정을 찾을 수 없습니다.');

    if (
      callingUser.role !== UserRole.SUPER_ADMIN &&
      callingUser.academyId &&
      event.academy?.id &&
      Number(callingUser.academyId) !== Number(event.academy.id)
    ) {
      throw new ForbiddenException('타 기관의 일정은 삭제할 수 없습니다.');
    }

    if (
      (callingUser.role === UserRole.HOMEROOM_TEACHER || callingUser.role === UserRole.TEACHER || callingUser.role === UserRole.SHUTTLE_TEACHER) &&
      (!event.targetClass || !isSameClass(event.targetClass, callingUser.assignedClass))
    ) {
      throw new ForbiddenException('본인 담당 반의 일정만 삭제할 수 있습니다.');
    }

    const deletedAcademyId = event.academy?.id || callingUser.academyId;
    await this.holidayRepo.remove(event);
    if (this.locationGateway && deletedAcademyId) {
      this.locationGateway.broadcastRouteUpdated(deletedAcademyId);
    }
    return { success: true, message: '일정이 삭제되었습니다.' };
  }

  /**
   * 캘린더 원아 결석 및 통학 변동 신청 (학부모, 담임교사, 관리자)
   * 관리자/담임교사=원아 결석/지각/픽업 설정
   * 학부모=자녀 결석/지각/픽업 설정
   */
  async createCalendarAbsence(callingUser: User, data: {
    studentId: number;
    startDate: string;
    endDate: string;
    overrideType?: OverrideType;
    reason?: string;
  }) {
    const student = await this.studentRepo.findOne({
      where: { id: data.studentId },
      relations: { assignedVehicle: true, parentUser: true, studentUser: true, academy: true },
    });
    if (!student) throw new NotFoundException('원아 정보를 찾을 수 없습니다.');

    if (callingUser.role === UserRole.PARENT) {
      const isMyChild =
        student.parentUser?.id === callingUser.id ||
        student.studentUser?.id === callingUser.id ||
        (student.phone && student.phone === callingUser.phone);
      if (!isMyChild) {
        throw new ForbiddenException('본인의 자녀에 대해서만 통학 변동을 신청할 수 있습니다.');
      }
    } else if (
      callingUser.role !== UserRole.SUPER_ADMIN &&
      callingUser.academyId &&
      student.academy?.id &&
      Number(callingUser.academyId) !== Number(student.academy.id)
    ) {
      throw new ForbiddenException('타 기관 원아의 출결 변동은 등록할 수 없습니다.');
    }

    const ovType = data.overrideType || OverrideType.ABSENCE;
    const typeLabelMap: Record<string, string> = {
      [OverrideType.ABSENCE]: '결석',
      [OverrideType.LATENESS]: '지각',
      [OverrideType.PICKUP]: '직접 픽업',
      [OverrideType.INDIVIDUAL_DISMISSAL]: '개별 하원',
      [OverrideType.NO_SHUTTLE]: '셔틀 미이용',
      [OverrideType.ONE_TIME_BOARDING]: '일회성 탑승',
    };
    const typeLabel = typeLabelMap[ovType] || '출결 변동';

    const override = this.overrideRepo.create({
      student,
      startDate: data.startDate,
      endDate: data.endDate,
      overrideType: ovType,
      reason: data.reason || `${typeLabel} 신청`,
    });

    const saved = await this.overrideRepo.save(override);

    try {
      const dateText = data.startDate === data.endDate ? data.startDate : `${data.startDate} ~ ${data.endDate}`;
      const notiTitle = `원아 ${typeLabel} 신청 안내`;
      const notiContent = `[${typeLabel} 신청] ${student.name} (${student.className || '반 미배정'}) - ${dateText}${data.reason ? ` (${data.reason})` : ''}`;

      // 신청 알림: 학부모·담임·차량 지도교사/기사에게 개인 알림
      await this.chatService?.notifyStudentRelated(
        student.id,
        notiTitle,
        notiContent,
        ['PARENT', 'HOMEROOM', 'VEHICLE'],
        {
          type: 'change_request',
          metadata: { type: 'change_request', studentId: student.id, startDate: data.startDate, endDate: data.endDate, overrideType: ovType },
        },
      );
    } catch (notiErr) {
      console.error('[createCalendarAbsence] Notification dispatch error:', notiErr);
    }

    const academyId = student.academy?.id || callingUser.academyId;
    if (this.locationGateway && academyId) {
      this.locationGateway.broadcastRouteUpdated(academyId);
    }

    return { success: true, override: saved };
  }

  /**
   * 캘린더 원아 결석 취소/삭제
   */
  async deleteCalendarAbsence(callingUser: User, overrideId: number) {
    const override = await this.overrideRepo.findOne({
      where: { id: overrideId },
      relations: { student: { parentUser: true, studentUser: true, academy: true } },
    });
    if (!override) throw new NotFoundException('결석 내역을 찾을 수 없습니다.');

    if (callingUser.role === UserRole.PARENT) {
      const isMyChild =
        override.student?.parentUser?.id === callingUser.id ||
        override.student?.studentUser?.id === callingUser.id ||
        (override.student?.phone && override.student.phone === callingUser.phone);
      if (!isMyChild) {
        throw new ForbiddenException('본인의 자녀 결석만 취소할 수 있습니다.');
      }
    } else if (
      callingUser.role !== UserRole.SUPER_ADMIN &&
      callingUser.academyId &&
      override.student?.academy?.id &&
      Number(callingUser.academyId) !== Number(override.student.academy.id)
    ) {
      throw new ForbiddenException('타 기관 원아의 결석 내역은 취소할 수 없습니다.');
    }

    const deletedAcademyId = override.student?.academy?.id || callingUser.academyId;
    await this.overrideRepo.remove(override);
    if (this.locationGateway && deletedAcademyId) {
      this.locationGateway.broadcastRouteUpdated(deletedAcademyId);
    }
    return { success: true, message: '결석 처리가 취소되었습니다.' };
  }

  /**
   * 메신저 결재 요청 생성 브리지 (MessagePanel.jsx 호환)
   */
  async createPaymentRequestFromChat(callingUser: User, data: any) {
    const studentId = data.studentId;
    const req = await this.createRequest(callingUser, {
      studentId,
      type: ChangeRequestType.CHANGE_LOCATION,
      targetDate: data.targetDate || kstDateString(),
      reason: data.reason || data.comment || '메신저 결재 요청',
      newAddress: data.suggestedLocation?.boardingLocation || data.address,
    });
    return { success: true, messageId: req.request.id, request: req.request };
  }

  /**
   * 메신저 결재 결정 브리지
   */
  async decidePaymentRequestFromChat(callingUser: User, id: number, decision: 'APPROVE' | 'REJECT', rejectionReason?: string) {
    const status = decision === 'APPROVE' ? ApprovalStatus.APPROVED : ApprovalStatus.REJECTED;
    return this.decideRequest(callingUser, id, status, rejectionReason);
  }
}
