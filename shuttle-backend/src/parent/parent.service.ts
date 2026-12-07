import { Injectable, BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, IsNull } from 'typeorm';
import * as bcrypt from 'bcrypt';
import { ScheduleOverride, OverrideType } from '../entities/schedule-override.entity';
import { ApprovalService } from '../approval/approval.service';
import { ChangeRequestType } from '../entities/approval-request.entity';
import { Notification } from '../entities/notification.entity';
import { Student } from '../entities/student.entity';
import { Vehicle } from '../entities/vehicle.entity';
import { ParentMessage } from '../entities/parent-message.entity';
import { StudentSchedule } from '../entities/student-schedule.entity';
import { RoutingService } from '../routing/routing.service';
import { User } from '../entities/user.entity';
import { PickupPoint } from '../entities/pickup-point.entity';

import { BoardPost } from '../entities/board-post.entity';
import { BoardPostRead } from '../entities/board-post-read.entity';
import { StudentInvite } from '../entities/student-invite.entity';
import { generateInviteCode, inviteExpiresAt } from '../utils/invite-code.util';
import { getStudentClassName, kstDateString, cleanStopLocationName } from '../utils/school.util';
import { applyBoardVisibility, getLinkedClassNames, getLinkedStudentIds } from '../utils/board-visibility.util';
import { resolveMediaRef, resolveMediaRefs } from '../utils/s3.util';
import { isNotificationEnabled, getUserNotificationSettings } from '../utils/notification.util';
import {
  normalizeBirthDate,
  deriveAgeFromBirthDate,
  extractAdditionalGuardians,
  syncGuardiansToRaw,
  GuardianEntry,
} from '../utils/guardian.util';
import { TeacherService } from '../teacher/teacher.service';
import { decrypt } from '../utils/crypto.util';

@Injectable()
export class ParentService {
  constructor(
    @InjectRepository(ScheduleOverride) private overrideRepository: Repository<ScheduleOverride>,
    @InjectRepository(Notification) private notificationRepository: Repository<Notification>,
    @InjectRepository(Student) private studentRepository: Repository<Student>,
    @InjectRepository(StudentSchedule) private scheduleRepository: Repository<StudentSchedule>,
    @InjectRepository(Vehicle) private vehicleRepository: Repository<Vehicle>,
    @InjectRepository(ParentMessage) private messageRepository: Repository<ParentMessage>,
    @InjectRepository(User) private userRepository: Repository<User>,
    @InjectRepository(PickupPoint) private pickupPointRepository: Repository<PickupPoint>,
    @InjectRepository(BoardPost) private boardPostRepository: Repository<BoardPost>,
    @InjectRepository(BoardPostRead) private boardPostReadRepository: Repository<BoardPostRead>,
    @InjectRepository(StudentInvite) private studentInviteRepository: Repository<StudentInvite>,
    private routingService: RoutingService,
    private approvalService: ApprovalService,
  ) {}

  private isPointInPolygon(point: number[], vs: number[][]) {
    const x = point[0], y = point[1];
    let inside = false;
    for (let i = 0, j = vs.length - 1; i < vs.length; j = i++) {
      const xi = vs[i][0], yi = vs[i][1];
      const xj = vs[j][0], yj = vs[j][1];
      const intersect = ((yi > y) != (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  private async findStudentByEmailFallback(email: string, relations: any = {}): Promise<Student | null> {
    if (!email) return null;
    const cleanEmail = email.trim().toLowerCase();
    const user = await this.userRepository.findOne({ where: { email: cleanEmail } });
    const candidates = await this.studentRepository.find({
      where: user?.academyId ? { academy: { id: user.academyId } } : {},
      relations: { parentUser: true, studentUser: true, ...relations },
    });
    for (const s of candidates) {
      if (s.parentUser?.email?.toLowerCase() === cleanEmail || s.studentUser?.email?.toLowerCase() === cleanEmail) {
        return s;
      }
      let rawObj: any = s.raw;
      if (typeof rawObj === 'string') {
        try { rawObj = JSON.parse(rawObj); } catch (e) { rawObj = {}; }
      }
      if (rawObj && typeof rawObj === 'object' && String(rawObj.email || '').trim().toLowerCase() === cleanEmail) {
        return s;
      }
    }
    return null;
  }

  async registerInfo(email: string, payload: any) {
    const user = await this.userRepository.findOne({ where: { email } });
    let student = await this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .leftJoinAndSelect('student.studentUser', 'studentUser')
      .leftJoinAndSelect('student.schedules', 'schedules')
      .where('parentUser.email = :email OR studentUser.email = :email', { email })
      .getOne();

    if (!student) {
      student = await this.findStudentByEmailFallback(email, { schedules: true });
    }

    if (!student && payload?.name && user?.academyId) {
      student = await this.studentRepository.findOne({
        where: { name: payload.name.trim(), academy: { id: user.academyId } },
        relations: { schedules: true, parentUser: true },
      });
    }

    if (!student) {
      student = new Student();
      student.name = payload.name;
      student.adminDisplayName = payload.name;
      student.address = payload.address;
      student.raw = { ...payload, email };
      if (user?.academyId) {
        student.academy = { id: user.academyId } as any;
      }
      if (user) {
        if (user.role === 'STUDENT') student.studentUser = user;
        else student.parentUser = user;
      }
      student = await this.studentRepository.save(student);
    } else {
      if (payload.name) {
        student.name = payload.name;
        student.adminDisplayName = payload.name;
      }
      if (payload.address) student.address = payload.address;
      const existingRaw = typeof student.raw === 'string' ? (() => { try { return JSON.parse(student.raw); } catch { return {}; } })() : (student.raw || {});
      student.raw = { ...existingRaw, ...payload, email };
      if (user && !student.parentUser && user.role === 'PARENT') {
        student.parentUser = user;
      }
      await this.studentRepository.save(student);
    }

    // Clear old schedules
    await this.scheduleRepository.delete({ student: { id: student.id } });

    // Save schedules
    if (payload.schedules && Array.isArray(payload.schedules)) {
      for (const sched of payload.schedules) {
        const schedule = new StudentSchedule();
        schedule.student = student;
        schedule.type = sched.type;
        schedule.dayOfWeek = sched.dayOfWeek;
        schedule.address = sched.address;
        schedule.latitude = sched.latitude;
        schedule.longitude = sched.longitude;
        schedule.isCustomLocation = sched.isCustomLocation || false;
        // Optionally find and assign vehicle here if provided
        await this.scheduleRepository.save(schedule);
      }
    }

    return { success: true, studentId: student.id };
  }

  async createOverride(email: string, targetDate: string, overrideType: OverrideType, reason: string, studentId?: number, endDate?: string) {
    // 1. Find student linked to this parent email (다자녀인 경우 studentId로 정확히 지정)
    const qb = this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .leftJoinAndSelect('student.studentUser', 'studentUser')
      .leftJoinAndSelect('student.academy', 'academy')
      .where('(parentUser.email = :email OR studentUser.email = :email)', { email });
    if (studentId) {
      qb.andWhere('student.id = :studentId', { studentId });
    }
    const student = await qb.getOne();

    if (!student) {
      throw new BadRequestException('연결된 원생 정보를 찾을 수 없습니다.');
    }

    // 2. Time limit removed as per request

    let latitude = null;
    let longitude = null;
    let newVehicleId = null;
    let newAddress = null;

    if (overrideType === OverrideType.CHANGE_LOCATION) {
      if (!reason || reason.trim() === '') {
        throw new BadRequestException('변경할 주소를 입력해주세요.');
      }
      newAddress = reason;
      
      const coords = await this.routingService.geocodeAddress(newAddress);
      if (!coords) {
        throw new BadRequestException('해당 주소를 좌표로 변환할 수 없습니다. 올바른 주소인지 확인해주세요.');
      }
      
      latitude = coords.lat;
      longitude = coords.lng;

      const academyId = student.academy?.id;
      const vehicles = academyId
        ? await this.vehicleRepository.find({ where: { academy: { id: academyId } } })
        : [];
      for (const v of vehicles) {
        if (v.polygonCoordinates) {
          try {
            const polygon = typeof v.polygonCoordinates === 'string' ? JSON.parse(v.polygonCoordinates) : v.polygonCoordinates;
            if (Array.isArray(polygon) && polygon.length > 2) {
              if (this.isPointInPolygon([latitude, longitude], polygon)) {
                newVehicleId = v.id;
                break;
              }
            }
          } catch(e) {}
        }
      }
    }

    // 3. 통학 변경 신청 (ApprovalRequest) 단일 생성 및 기관 관리자 승인 절차 연동
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('사용자를 찾을 수 없습니다.');

    let appType: ChangeRequestType;
    switch (overrideType) {
      case OverrideType.ABSENCE:
        appType = ChangeRequestType.ABSENCE;
        break;
      case OverrideType.LATENESS:
        appType = ChangeRequestType.LATENESS;
        break;
      case OverrideType.PICKUP:
        appType = ChangeRequestType.PICKUP;
        break;
      case OverrideType.INDIVIDUAL_DISMISSAL:
        appType = ChangeRequestType.INDIVIDUAL_DISMISSAL;
        break;
      case OverrideType.NO_SHUTTLE:
        appType = ChangeRequestType.NO_SHUTTLE;
        break;
      case OverrideType.ONE_TIME_BOARDING:
        appType = ChangeRequestType.ONE_TIME_BOARDING;
        break;
      default:
        appType = ChangeRequestType.CHANGE_LOCATION;
        break;
    }

    const reqRes = await this.approvalService.createRequest(user, {
      studentId: student.id,
      type: appType,
      targetDate,
      startDate: targetDate,
      endDate: endDate || targetDate,
      reason,
      newAddress: newAddress || undefined,
      newLatitude: latitude || undefined,
      newLongitude: longitude || undefined,
      targetVehicleId: newVehicleId || undefined,
    });

    return {
      success: true,
      message: '성공적으로 신청되었습니다. 기관 관리자의 승인 후 최종 반영됩니다.',
      request: reqRes.request,
    };
  }

  async getNotifications(email: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) return [];

    const student = await this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .leftJoinAndSelect('student.studentUser', 'studentUser')
      .leftJoinAndSelect('student.assignedVehicle', 'vehicle')
      .leftJoinAndSelect('student.academy', 'academy')
      .where('parentUser.id = :uid OR studentUser.id = :uid OR parentUser.email = :email OR studentUser.email = :email', { uid: user.id, email })
      .getOne();

    const readKeys = new Set(Array.isArray(user.readNotificationKeys) ? user.readNotificationKeys : []);
    if (user.notificationSettings && user.notificationSettings.all === false) {
      return [];
    }

    const items: Array<{
      id: number;
      key: string;
      title: string;
      message: string;
      type: string;
      isRead: boolean;
      createdAt: Date;
    }> = [];

    // 1. Vehicle notifications (shuttle start/end, boarding, absence)
    if (student?.assignedVehicle) {
      const vNotis = await this.notificationRepository.find({
        where: { vehicle: { id: student.assignedVehicle.id } },
        order: { createdAt: 'DESC' },
        take: 30,
      });

      const myChildNames = [student.adminDisplayName, student.name].filter(Boolean) as string[];
      for (const n of vNotis) {
        const msg = n.message || '';
        // 차량 운행 기록(다른 원아의 탑승·하차·결석 기록)은 학부모에게 보여주지 않는다. 우리 아이 기록만
        if (n.type === 'VEHICLE_LOG' && !myChildNames.some(nm => msg.includes(nm))) continue;
        if (msg.includes('원생') && !myChildNames.some(nm => msg.includes(nm))) continue;
        let type = 'NOTICE';
        let title = '공지 알림';
        if (msg.includes('운행이 시작')) {
          if (user.notifyShuttleOperation === false) continue;
          type = 'SHUTTLE';
          title = '셔틀 운행 시작';
        } else if (msg.includes('운행이 종료')) {
          if (user.notifyShuttleOperation === false) continue;
          type = 'SHUTTLE';
          title = '셔틀 운행 종료';
        } else if (msg.includes('탑승')) {
          type = 'BOARDING';
          title = '원아 탑승 완료';
        } else if (msg.includes('결석') || msg.includes('미탑승')) {
          type = 'ABSENCE';
          title = '결석 처리 안내';
        }

        const key = `n_${n.id}`;
        items.push({
          id: n.id,
          key,
          title,
          message: msg,
          type,
          isRead: readKeys.has(key),
          createdAt: n.createdAt,
        });
      }
    }

    // 2. Direct Messages (Teacher / Admin)
    const qbMsg = this.messageRepository.createQueryBuilder('msg')
      .leftJoinAndSelect('msg.student', 'student')
      .where('msg.receiverUserId = :uid', { uid: user.id });

    if (student) {
      qbMsg.orWhere('(msg.studentId = :sid AND msg.targetRoles LIKE :pRole)', { sid: student.id, pRole: '%PARENT%' });
    }
    const msgs = await qbMsg.orderBy('msg.createdAt', 'DESC').take(30).getMany();

    for (const m of msgs) {
      const key = `m_${m.id}`;
      items.push({
        id: m.id,
        key,
        title: '선생님/원장님 메시지',
        message: m.message,
        type: 'MESSAGE',
        isRead: m.isRead || readKeys.has(key),
        createdAt: m.createdAt,
      });
    }

    // 3. New Board Posts / Notices (새 알림장 / 새 게시물)
    const academyId = student?.academy?.id || user.academyId;
    if (academyId) {
      const [classNames, linkedStudentIds] = await Promise.all([
        getLinkedClassNames(this.studentRepository, user.id),
        getLinkedStudentIds(this.studentRepository, user.id),
      ]);
      if (classNames.length === 0 && student) {
        const own = getStudentClassName(student);
        if (own) classNames.push(own);
      }
      if (student?.id && !linkedStudentIds.includes(student.id)) {
        linkedStudentIds.push(student.id);
      }
      const postQb = this.boardPostRepository.createQueryBuilder('post')
        .where('post.academyId = :aid', { aid: academyId });

      applyBoardVisibility(postQb, classNames, 'post', { studentIds: linkedStudentIds });

      const posts = await postQb.orderBy('post.createdAt', 'DESC').take(25).getMany();
      for (const p of posts) {
        const isNotice = p.postType === 'NOTICE';
        if (isNotice) {
          if (!isNotificationEnabled(user, 'notice')) continue;
        } else {
          if (!isNotificationEnabled(user, 'post')) continue;
        }

        const key = `p_${p.id}`;
        const preview = p.content ? (p.content.length > 50 ? p.content.slice(0, 50) + '...' : p.content) : p.title;
        items.push({
          id: p.id,
          key,
          title: isNotice ? `[새 알림장] ${p.title}` : `[새 게시물] ${p.title}`,
          message: preview,
          type: isNotice ? 'NOTICE' : 'POST',
          isRead: readKeys.has(key),
          createdAt: p.createdAt,
        });
      }
    }

    items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return items.slice(0, 50);
  }

  async getUnreadNotificationCount(email: string): Promise<{ count: number }> {
    const list = await this.getNotifications(email);
    const count = list.filter((n: any) => !n.isRead).length;
    return { count };
  }

  async readAllNotifications(email: string) {
    const notifications = await this.getNotifications(email);
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) return { success: true };

    const keys = notifications.map((n: any) => n.key).filter(Boolean);
    const readKeys = new Set(Array.isArray(user.readNotificationKeys) ? user.readNotificationKeys : []);
    keys.forEach(k => readKeys.add(k));
    user.readNotificationKeys = Array.from(readKeys);
    await this.userRepository.save(user);

    await this.messageRepository.createQueryBuilder()
      .update(ParentMessage)
      .set({ isRead: true })
      .where('receiverUserId = :uid', { uid: user.id })
      .execute()
      .catch(() => {});

    return { success: true };
  }

  async getNotificationSettings(email: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');
    return getUserNotificationSettings(user);
  }

  async updateNotificationSettings(email: string, settings: Record<string, boolean>) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');
    const current = user.notificationSettings || {};
    const updated = { ...current, ...settings };

    // 기존 notifyBoardPost 설정 시 notifyNotice, notifyPost 둘 다에 반영
    if (settings.notifyBoardPost !== undefined) {
      user.notifyBoardPost = !!settings.notifyBoardPost;
      if (settings.notifyNotice === undefined) {
        user.notifyNotice = !!settings.notifyBoardPost;
        updated.notifyNotice = !!settings.notifyBoardPost;
        updated.notice = !!settings.notifyBoardPost;
      }
      if (settings.notifyPost === undefined) {
        user.notifyPost = !!settings.notifyBoardPost;
        updated.notifyPost = !!settings.notifyBoardPost;
        updated.post = !!settings.notifyBoardPost;
      }
    }
    if (settings.notifyNotice !== undefined) {
      user.notifyNotice = !!settings.notifyNotice;
      updated.notice = !!settings.notifyNotice;
    }
    if (settings.notice !== undefined) {
      user.notifyNotice = !!settings.notice;
      updated.notifyNotice = !!settings.notice;
    }
    if (settings.notifyPost !== undefined) {
      user.notifyPost = !!settings.notifyPost;
      updated.post = !!settings.notifyPost;
    }
    if (settings.post !== undefined) {
      user.notifyPost = !!settings.post;
      updated.notifyPost = !!settings.post;
    }
    if (settings.notifyShuttleOperation !== undefined) {
      user.notifyShuttleOperation = !!settings.notifyShuttleOperation;
    }

    user.notificationSettings = updated;
    await this.userRepository.save(user);
    return {
      success: true,
      settings: getUserNotificationSettings(user),
    };
  }

  async getRoute(email: string, studentId?: number, direction: string = 'GOTO') {
    let student: Student | null = null;

    if (studentId) {
      student = await this.studentRepository.createQueryBuilder('student')
        .leftJoinAndSelect('student.parentUser', 'parentUser')
        .leftJoinAndSelect('student.studentUser', 'studentUser')
        .leftJoinAndSelect('student.assignedVehicle', 'vehicle')
        .leftJoinAndSelect('student.assignedDepartureVehicle', 'depVehicle')
        .leftJoinAndSelect('student.academy', 'academy')
        .where('student.id = :studentId AND (parentUser.email = :email OR studentUser.email = :email)', { studentId, email })
        .getOne();
    }

    if (!student) {
      student = await this.studentRepository.createQueryBuilder('student')
        .leftJoinAndSelect('student.parentUser', 'parentUser')
        .leftJoinAndSelect('student.studentUser', 'studentUser')
        .leftJoinAndSelect('student.assignedVehicle', 'vehicle')
        .leftJoinAndSelect('student.assignedDepartureVehicle', 'depVehicle')
        .leftJoinAndSelect('student.academy', 'academy')
        .where('parentUser.email = :email OR studentUser.email = :email', { email })
        .getOne();
    }

    if (!student) {
      student = await this.findStudentByEmailFallback(email, { assignedVehicle: true, assignedDepartureVehicle: true, academy: true });
    }

    const isGohome = direction?.toUpperCase() === 'GOHOME' || direction?.toUpperCase() === 'AFTERNOON' || direction?.toUpperCase() === 'ALIGHTING';
    const currentDir = isGohome ? 'AFTERNOON' : 'MORNING';
    const localISOTime = kstDateString();
    const overrides = await this.overrideRepository
      .createQueryBuilder('ov')
      .leftJoinAndSelect('ov.student', 'student')
      .where('ov.startDate <= :today AND ov.endDate >= :today', { today: localISOTime })
      .getMany();

    // 오늘 승인된 일회성 탑승/탑승지 변경 오버라이드가 있으면 해당 임시 차량을 최우선 사용
    let routeVehicle: Vehicle | null = student
      ? (isGohome ? (student.assignedDepartureVehicle || student.assignedVehicle) : (student.assignedVehicle || student.assignedDepartureVehicle))
      : null;
    const myRideOverride = student
      ? overrides.find(
          ov =>
            ov.student?.id === student!.id &&
            (ov.overrideType === OverrideType.ONE_TIME_BOARDING || ov.overrideType === OverrideType.CHANGE_LOCATION) &&
            (!ov.direction || ov.direction === 'ALL' || ov.direction === currentDir),
        )
      : null;
    if (myRideOverride?.newVehicleId) {
      const ovVehicle = await this.vehicleRepository.findOne({ where: { id: myRideOverride.newVehicleId } });
      if (ovVehicle) routeVehicle = ovVehicle;
    }

    if (!student || !routeVehicle) {
      return { routePoints: [], stops: [], academy: null, myChildStop: null, academyPickupPoints: [] };
    }

    // Get all students assigned to this vehicle (소속 유치원 일치 보장)
    const allStudents = await this.studentRepository.find({
      where: [
        { assignedVehicle: { id: routeVehicle.id }, ...(student.academy ? { academy: { id: student.academy.id } } : {}) },
        { assignedDepartureVehicle: { id: routeVehicle.id }, ...(student.academy ? { academy: { id: student.academy.id } } : {}) },
      ],
      relations: { academy: true }
    });
    // 임시 탑승/차량 이동으로 이 차량에 배정된 내 아이가 목록에 없으면 포함
    if (myRideOverride && !allStudents.some(s => s.id === student!.id)) {
      allStudents.push(student);
    }

    const excludedStudentIds = new Set<number>();
    const overrideLocMap = new Map<number, { lat?: number; lng?: number; address?: string }>();
    for (const ov of overrides) {
      if (!ov.student?.id) continue;
      if (ov.direction && ov.direction !== 'ALL' && ov.direction !== currentDir) continue;
      if (
        ov.overrideType === OverrideType.ABSENCE ||
        ov.overrideType === OverrideType.NO_SHUTTLE ||
        (isGohome && (ov.overrideType === OverrideType.PICKUP || ov.overrideType === OverrideType.INDIVIDUAL_DISMISSAL))
      ) {
        excludedStudentIds.add(ov.student.id);
      } else if (ov.overrideType === OverrideType.CHANGE_LOCATION || ov.overrideType === OverrideType.ONE_TIME_BOARDING) {
        if (ov.newVehicleId && Number(ov.newVehicleId) !== Number(routeVehicle.id)) {
          excludedStudentIds.add(ov.student.id);
        } else if (ov.latitude != null && ov.longitude != null) {
          overrideLocMap.set(ov.student.id, { lat: Number(ov.latitude), lng: Number(ov.longitude), address: ov.newAddress || undefined });
        }
      }
    }

    // Extract valid locations
    const stops = allStudents
      .filter(s => {
        const ovLoc = overrideLocMap.get(s.id);
        const lat = ovLoc?.lat ?? s.latitude;
        const lng = ovLoc?.lng ?? s.longitude;
        return lat && lng && s.boardStatus !== 'ABSENT' && !excludedStudentIds.has(s.id);
      })
      .map(s => {
        const isMyChild = s.id === student!.id;
        const ovLoc = overrideLocMap.get(s.id);
        // 다른 원아의 이름은 학부모에게 보내지 않는다. 내 아이만 이름을, 다른 정류장은 주소(없으면 '다른 탑승지')만 보여 준다.
        const otherStopText = (ovLoc?.address || (isGohome
          ? (s.dropoffLocation || s.boardingLocation || s.address)
          : (s.boardingLocation || s.address))) || '다른 탑승지';
        const displayName = isMyChild
          ? `${s.adminDisplayName || s.name} (우리 아이 ${isGohome ? '하차지' : '탑승지'})`
          : otherStopText;
        
        // 정류장 예정 시각: 원장 웹에 입력된 값만 보낸다(없으면 null). 지어낸 기본 시각은 지연 안내를 틀리게 만든다.
        const rawT: any = s.raw || {};
        const expectedTime: string | null = (isGohome
          ? (rawT['하원예상시간'] || rawT['예상하차시간'] || rawT['하원시간'])
          : (rawT['등원예상시간'] || rawT['예상탑승시간'] || rawT['등원시간'])) || null;

        const stopAddress = ovLoc?.address || (isGohome 
          ? (s.dropoffLocation || s.boardingLocation || s.address)
          : (s.boardingLocation || s.address));

        return {
          id: s.id,
          name: displayName,
          rawName: isMyChild ? s.name : undefined,
          isMyChild,
          address: stopAddress,
          latitude: parseFloat((ovLoc?.lat ?? s.latitude) as any),
          longitude: parseFloat((ovLoc?.lng ?? s.longitude) as any),
          expectedTime,
        };
      });

    const academy = student.academy;
    const routePoints: any[] = [];
    if (academy && academy.latitude && academy.longitude) {
      routePoints.push({
        latitude: parseFloat(academy.latitude as any),
        longitude: parseFloat(academy.longitude as any),
        title: academy.name || '유치원'
      });
    }

    // 경로선용 좌표만 보낸다. 다른 원아의 이름은 학부모에게 보내지 않는다.
    stops.forEach(s => {
      routePoints.push({ latitude: s.latitude, longitude: s.longitude });
    });

    if (academy && academy.latitude && academy.longitude && stops.length > 0) {
      routePoints.push({
        latitude: parseFloat(academy.latitude as any),
        longitude: parseFloat(academy.longitude as any),
        title: academy.name || '유치원'
      });
    }

    let academyPickupPoints: any[] = [];
    if (academy) {
      academyPickupPoints = await this.pickupPointRepository.find({ where: { academy: { id: academy.id } } });
    }

    const myChildStop = stops.find(s => s.isMyChild) || null;
    // 기사 지도와 동일하게 노선 전체의 경유지(탑승지/하차지)를 학부모 지도에도 모두 전달 (내 아이는 isMyChild=true)
    const parentVisibleStops = stops;

    return {
      vehicleId: routeVehicle.id,
      academy: academy ? {
        latitude: parseFloat(academy.latitude as any),
        longitude: parseFloat(academy.longitude as any),
        name: academy.name
      } : null,
      stops: parentVisibleStops,
      routePoints,
      academyPickupPoints,
      myChildStop
    };
  }

  async getRoutePath(email: string, studentId?: number, direction?: string) {
    const qb = this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .leftJoinAndSelect('student.studentUser', 'studentUser')
      .leftJoinAndSelect('student.assignedVehicle', 'vehicle')
      .leftJoinAndSelect('student.assignedDepartureVehicle', 'depVehicle')
      .where('(parentUser.email = :email OR studentUser.email = :email)', { email });

    if (studentId) {
      qb.andWhere('student.id = :studentId', { studentId });
    }

    let student = await qb.getOne();

    if (!student) {
      student = await this.findStudentByEmailFallback(email, { assignedVehicle: true, assignedDepartureVehicle: true });
    }

    const dir = String(direction || '').toUpperCase();
    const isAfternoon = dir === 'AFTERNOON' || dir === 'RETURN' || dir === 'OUT' || dir === 'GOHOME' || dir === 'ALIGHTING';
    const currentDir = isAfternoon ? 'AFTERNOON' : 'MORNING';
    let pathVehicleId: number | null = (isAfternoon
      ? (student?.assignedDepartureVehicle?.id || student?.assignedVehicle?.id)
      : (student?.assignedVehicle?.id || student?.assignedDepartureVehicle?.id)) || null;
    if (student?.id) {
      const todayStr = kstDateString();
      const myOverrides = await this.overrideRepository
        .createQueryBuilder('ov')
        .where('ov.studentId = :sid', { sid: student.id })
        .andWhere('ov.startDate <= :today AND ov.endDate >= :today', { today: todayStr })
        .getMany()
        .catch(() => []);
      const rideOv = myOverrides.find(
        ov =>
          (ov.overrideType === OverrideType.ONE_TIME_BOARDING || ov.overrideType === OverrideType.CHANGE_LOCATION) &&
          ov.newVehicleId &&
          (!ov.direction || ov.direction === 'ALL' || ov.direction === currentDir),
      );
      if (rideOv?.newVehicleId) {
        pathVehicleId = Number(rideOv.newVehicleId);
      }
    }
    if (!pathVehicleId) {
      return { path: [], progressIndex: 0 };
    }

    return TeacherService.getRoutePathForVehicle(pathVehicleId);
  }

  async createMessage(email: string, targetRoles: string[], message: string) {
    if (!message || message.trim() === '') {
      throw new BadRequestException('메시지 내용을 입력해주세요.');
    }
    if (!targetRoles || targetRoles.length === 0) {
      throw new BadRequestException('수신 대상을 선택해주세요.');
    }

    const student = await this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .leftJoinAndSelect('student.assignedVehicle', 'vehicle')
      .leftJoinAndSelect('vehicle.driverUser', 'driverUser')
      .leftJoinAndSelect('vehicle.teacherUser', 'teacherUser')
      .leftJoinAndSelect('vehicle.academy', 'academy')
      .leftJoinAndSelect('academy.owner', 'owner')
      .where('parentUser.email = :email', { email })
      .getOne();

    if (!student) {
      throw new BadRequestException('학부모님과 연결된 원생 정보를 찾을 수 없습니다.');
    }

    let activeVehicle = student.assignedVehicle;

    const localISOTime = kstDateString();
    
    const override = await this.overrideRepository.findOne({
      where: { 
        student: { id: student.id },
        startDate: localISOTime,
        overrideType: OverrideType.CHANGE_LOCATION
      }
    });

    if (override && override.newVehicleId) {
      const newVehicle = await this.vehicleRepository.findOne({ 
        where: { id: override.newVehicleId },
        relations: {
          driverUser: true,
          teacherUser: true,
          academy: { owner: true }
        }
      });
      if (newVehicle) {
        activeVehicle = newVehicle;
      }
    }

    const receivers: User[] = [];
    if (activeVehicle) {
      if (targetRoles.includes('DRIVER') && activeVehicle.driverUser) receivers.push(activeVehicle.driverUser);
      if ((targetRoles.includes('TEACHER') || targetRoles.includes('SHUTTLE_TEACHER')) && activeVehicle.teacherUser) receivers.push(activeVehicle.teacherUser);
      if (targetRoles.includes('ACADEMY_ADMIN') && activeVehicle.academy?.owner) receivers.push(activeVehicle.academy.owner);
    }

    if (receivers.length > 0) {
      for (const receiver of receivers) {
        const parentMessage = this.messageRepository.create({
          student,
          targetRoles,
          message,
          receiverUser: receiver
        });
        await this.messageRepository.save(parentMessage);
      }
    } else {
      const parentMessage = this.messageRepository.create({
        student,
        targetRoles,
        message
      });
      await this.messageRepository.save(parentMessage);
    }

    return { success: true, message: '메시지가 성공적으로 전송되었습니다.' };
  }

  async readMessage(param: { messageId?: number; notificationKey?: string } | number, email: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    const messageId = typeof param === 'number' ? param : param?.messageId;
    const notificationKey = typeof param === 'object' ? param?.notificationKey : undefined;

    let readKeys = Array.isArray(user.readNotificationKeys) ? [...user.readNotificationKeys] : [];

    if (notificationKey) {
      if (!readKeys.includes(notificationKey)) readKeys.push(notificationKey);
    }

    if (messageId) {
      const msg = await this.messageRepository.findOne({ where: { id: messageId } });
      if (msg) {
        msg.isRead = true;
        await this.messageRepository.save(msg);
      }
      const mKey = `m_${messageId}`;
      const nKey = `n_${messageId}`;
      const pKey = `p_${messageId}`;
      if (!readKeys.includes(mKey)) readKeys.push(mKey);
      if (!readKeys.includes(nKey)) readKeys.push(nKey);
      if (!readKeys.includes(pKey)) readKeys.push(pKey);
    }

    user.readNotificationKeys = readKeys;
    await this.userRepository.save(user);
    return { success: true };
  }

  private async getStudentActiveOverrideAndPending(studentId: number) {
    const localISOTime = kstDateString();
    const nowKst = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Seoul' }));
    let targetDateStr = localISOTime;
    const dayOfWeek = nowKst.getDay();
    if (dayOfWeek === 0) {
      const nextMon = new Date(nowKst);
      nextMon.setDate(nowKst.getDate() + 1);
      targetDateStr = nextMon.toISOString().slice(0, 10);
    } else if (dayOfWeek === 6) {
      const nextMon = new Date(nowKst);
      nextMon.setDate(nowKst.getDate() + 2);
      targetDateStr = nextMon.toISOString().slice(0, 10);
    }

    const override = await this.overrideRepository.createQueryBuilder('ov')
      .leftJoinAndSelect('ov.approvalRequest', 'approvalRequest')
      .where('ov.studentId = :studentId', { studentId })
      .andWhere(
        '((ov.startDate <= :targetDate AND ov.endDate >= :targetDate) OR (ov.startDate <= :today AND ov.endDate >= :today))',
        { targetDate: targetDateStr, today: localISOTime }
      )
      .andWhere('ov.overrideType IN (:...types)', { types: [OverrideType.CHANGE_LOCATION, OverrideType.ONE_TIME_BOARDING] })
      .orderBy('ov.id', 'DESC')
      .getOne().catch(() => null);

    const pendingRequests = await this.studentRepository.query(`
      SELECT ar.id, ar.type, ar."targetDate", ar.direction, ar."newAddress", ar."targetVehicleId", v."busNumber" as "busNumber",
             v."teacherName" as "teacherName", v."teacherPhone" as "teacherPhone"
      FROM approval_requests ar
      LEFT JOIN vehicles v ON ar."targetVehicleId" = v.id
      WHERE ar."studentId" = $1
        AND ar.status = 'PENDING'
        AND (ar."targetDate" >= $2 OR ar."targetDate" = $3)
      ORDER BY ar.id DESC LIMIT 1
    `, [studentId, localISOTime, targetDateStr]).catch(() => []);
    const pendingReq = pendingRequests && pendingRequests[0];

    const hasNewerPending = Boolean(
      pendingReq && (!override || !override.approvalRequest?.id || Number(pendingReq.id) > Number(override.approvalRequest.id))
    );

    return { override, pendingReq, hasNewerPending, localISOTime, targetDateStr };
  }

  async getTodaySchedule(email: string, studentId?: number) {
    const qb = this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .leftJoinAndSelect('student.studentUser', 'studentUser')
      .leftJoinAndSelect('student.assignedVehicle', 'vehicle')
      .leftJoinAndSelect('student.assignedDepartureVehicle', 'depVehicle')
      .leftJoinAndSelect('student.schedules', 'schedules')
      .where('(parentUser.email = :email OR studentUser.email = :email)', { email });

    if (studentId) {
      qb.andWhere('student.id = :studentId', { studentId });
    }

    const student = await qb.getOne();

    if (!student) {
      return null;
    }

    const days = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
    const kstNow = new Date(Date.now() + 9 * 3600 * 1000);
    const todayDayStr = days[kstNow.getUTCDay()];
    
    const normalSchedule = student.schedules?.find(s => s.dayOfWeek === todayDayStr);

    const morningStop = cleanStopLocationName(student.boardingLocation || normalSchedule?.address || student.address || '탑승지 미지정');
    const afternoonStop = cleanStopLocationName(student.dropoffLocation || student.boardingLocation || normalSchedule?.address || student.address || '하차지 미지정');

    let result = {
      isChanged: false,
      dateStr: new Date().toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'long', day: 'numeric' }),
      address: morningStop,
      boardingLocation: morningStop,
      dropoffLocation: afternoonStop,
      vehicleName: student.assignedVehicle?.busNumber || '차량 미배정',
      departureVehicleName: student.assignedDepartureVehicle?.busNumber || student.assignedVehicle?.busNumber || '차량 미배정',
      teacherName: student.assignedVehicle?.teacherName || '',
      teacherPhone: student.assignedVehicle?.teacherPhone || '',
      timeString: '15시 30분', // 임시 예상 시간
    };

    const { override, pendingReq, hasNewerPending, localISOTime } = await this.getStudentActiveOverrideAndPending(student.id);
    const decryptedPendingTeacherPhone = pendingReq?.teacherPhone ? (decrypt(pendingReq.teacherPhone) || '') : '';

    if (hasNewerPending && pendingReq && pendingReq.newAddress) {
      result.isChanged = true;
      const cleanNew = cleanStopLocationName(pendingReq.newAddress);
      result.address = cleanNew;
      result.boardingLocation = cleanNew;
      result.dropoffLocation = cleanNew;
      if (pendingReq.busNumber) {
        result.vehicleName = pendingReq.busNumber;
        result.teacherName = pendingReq.teacherName || '';
        result.teacherPhone = decryptedPendingTeacherPhone;
      }
    } else if (override && override.newAddress) {
      result.isChanged = true;
      const cleanNew = cleanStopLocationName(override.newAddress);
      result.address = cleanNew;
      result.boardingLocation = cleanNew;
      result.dropoffLocation = cleanNew;
      
      if (override.newVehicleId) {
        const newVehicle = await this.vehicleRepository.findOne({ where: { id: override.newVehicleId } });
        if (newVehicle) {
          result.vehicleName = newVehicle.busNumber;
          result.teacherName = newVehicle.teacherName;
          result.teacherPhone = newVehicle.teacherPhone;
        }
      }
    } else if (pendingReq && pendingReq.newAddress) {
      result.isChanged = true;
      result.address = pendingReq.newAddress;
      result.boardingLocation = pendingReq.newAddress;
      result.dropoffLocation = pendingReq.newAddress;
      if (pendingReq.busNumber) {
        result.vehicleName = pendingReq.busNumber;
        result.teacherName = pendingReq.teacherName || '';
        result.teacherPhone = decryptedPendingTeacherPhone;
      }
    }

    (result as any).hasTodayBoarding = await this.approvalService.hasTodayBoarding(student.id, localISOTime);
    (result as any).hasTodayAbsence = await this.approvalService.hasTodayAbsence(student.id, localISOTime);

    return result;
  }

  async getMyChild(email: string) {
    let student = await this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .leftJoinAndSelect('student.studentUser', 'studentUser')
      .leftJoinAndSelect('student.assignedVehicle', 'vehicle')
      .leftJoinAndSelect('student.assignedDepartureVehicle', 'depVehicle')
      .leftJoinAndSelect('student.academy', 'academy')
      .where('parentUser.email = :email OR studentUser.email = :email', { email })
      .getOne();

    if (!student) {
      student = await this.findStudentByEmailFallback(email, { assignedVehicle: true, assignedDepartureVehicle: true, academy: true });
    }

    if (!student) return null;

    let rawObj: any = {};
    if (typeof student.raw === 'string') {
      try { rawObj = JSON.parse(student.raw); } catch (e) { rawObj = {}; }
    } else if (student.raw && typeof student.raw === 'object') {
      rawObj = student.raw;
    }

    const allergies = student.allergies || rawObj['알레르기'] || rawObj['알러지'] || '';
    const { override, pendingReq, hasNewerPending } = await this.getStudentActiveOverrideAndPending(student.id);
    const effectiveBoardingLoc = cleanStopLocationName((hasNewerPending && pendingReq?.newAddress)
      ? pendingReq.newAddress
      : (override?.newAddress || pendingReq?.newAddress || student.boardingLocation || student.address));
    const effectiveDropoffLoc = cleanStopLocationName((hasNewerPending && pendingReq?.newAddress)
      ? pendingReq.newAddress
      : (override?.newAddress || pendingReq?.newAddress || student.dropoffLocation || student.boardingLocation || student.address));
    const effectiveVehicleName = (hasNewerPending && pendingReq?.busNumber)
      ? pendingReq.busNumber
      : ((override?.newVehicleId ? (await this.vehicleRepository.findOne({ where: { id: override.newVehicleId } }))?.busNumber : null) || pendingReq?.busNumber || student.assignedVehicle?.busNumber || '차량 미배정');

    return {
      id: student.id,
      name: student.adminDisplayName || student.name,
      realName: student.name,
      address: student.address,
      boardingLocation: effectiveBoardingLoc,
      dropoffLocation: effectiveDropoffLoc,
      allergies,
      className: student.className || rawObj['반명'] || rawObj['반'] || '',
      academyName: student.academy?.name || rawObj['유치원명'] || '',
      vehicleName: effectiveVehicleName,
      inVehicleName: effectiveVehicleName,
      outVehicleName: student.assignedDepartureVehicle?.busNumber || effectiveVehicleName,
      approvalStatus: hasNewerPending ? 'PENDING' : (override ? 'APPROVED' : student.approvalStatus),
      isNotRiding: (override || pendingReq) ? false : !!student.isNotRiding,
      boardStatus: student.boardStatus || 'WAITING',
      latitude: override?.latitude ?? student.latitude ?? null,
      longitude: override?.longitude ?? student.longitude ?? null,
      isOverride: Boolean(override),
    };
  }

  async getMyChildren(email: string) {
    const students = await this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .leftJoinAndSelect('student.studentUser', 'studentUser')
      .leftJoinAndSelect('student.assignedVehicle', 'vehicle')
      .leftJoinAndSelect('student.assignedDepartureVehicle', 'depVehicle')
      .leftJoinAndSelect('student.academy', 'academy')
      .where('parentUser.email = :email OR studentUser.email = :email', { email })
      .getMany();

    if (students.length === 0) {
      const fb = await this.findStudentByEmailFallback(email, { assignedVehicle: true, assignedDepartureVehicle: true, academy: true });
      if (fb) students.push(fb);
    }

    return Promise.all(students.map(async s => {
      let rawObj: any = {};
      if (typeof s.raw === 'string') {
        try { rawObj = JSON.parse(s.raw); } catch (e) { rawObj = {}; }
      } else if (s.raw && typeof s.raw === 'object') {
        rawObj = s.raw;
      }
      const { override, pendingReq, hasNewerPending } = await this.getStudentActiveOverrideAndPending(s.id);
      const effectiveBoardingLoc = cleanStopLocationName((hasNewerPending && pendingReq?.newAddress)
        ? pendingReq.newAddress
        : (override?.newAddress || pendingReq?.newAddress || s.boardingLocation || s.address));
      const effectiveDropoffLoc = cleanStopLocationName((hasNewerPending && pendingReq?.newAddress)
        ? pendingReq.newAddress
        : (override?.newAddress || pendingReq?.newAddress || s.dropoffLocation || s.boardingLocation || s.address));
      const effectiveVehicleName = (hasNewerPending && pendingReq?.busNumber)
        ? pendingReq.busNumber
        : ((override?.newVehicleId ? (await this.vehicleRepository.findOne({ where: { id: override.newVehicleId } }))?.busNumber : null) || pendingReq?.busNumber || s.assignedVehicle?.busNumber || '차량 미배정');

      return {
        id: s.id,
        name: s.adminDisplayName || s.name,
        realName: s.name,
        address: s.address,
        boardingLocation: effectiveBoardingLoc,
        dropoffLocation: effectiveDropoffLoc,
        allergies: s.allergies || rawObj['알레르기'] || '',
        className: s.className || rawObj['반명'] || rawObj['반'] || '',
        academyName: s.academy?.name || rawObj['유치원명'] || '',
        vehicleName: effectiveVehicleName,
        inVehicleName: effectiveVehicleName,
        outVehicleName: s.assignedDepartureVehicle?.busNumber || effectiveVehicleName,
        approvalStatus: hasNewerPending ? 'PENDING' : (override ? 'APPROVED' : s.approvalStatus),
        isNotRiding: (override || pendingReq) ? false : !!s.isNotRiding,
        boardStatus: s.boardStatus || 'WAITING',
        latitude: override?.latitude ?? s.latitude ?? null,
        longitude: override?.longitude ?? s.longitude ?? null,
        isOverride: Boolean(override),
      };
    }));
  }

  async updateChildAllergies(email: string, allergies: string, studentId?: number) {
    const qb = this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .leftJoinAndSelect('student.studentUser', 'studentUser')
      .where('(parentUser.email = :email OR studentUser.email = :email)', { email });
    if (studentId) {
      qb.andWhere('student.id = :studentId', { studentId });
    }
    let student = await qb.getOne();

    if (!student) {
      student = await this.findStudentByEmailFallback(email);
    }

    if (!student) {
      throw new BadRequestException('연결된 원아 정보를 찾을 수 없습니다.');
    }

    student.allergies = (allergies || '').trim();

    let rawObj: any = student.raw;
    if (typeof rawObj === 'string') {
      try { rawObj = JSON.parse(rawObj); } catch (e) { rawObj = {}; }
    }
    if (!rawObj || typeof rawObj !== 'object') rawObj = {};
    rawObj['알레르기'] = student.allergies;
    student.raw = rawObj;

    await this.studentRepository.save(student);

    return {
      success: true,
      studentId: student.id,
      allergies: student.allergies
    };
  }

  async getProfile(email: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('사용자를 찾을 수 없습니다.');

    let child = await this.getMyChild(email);

    return {
      email: user.email,
      name: user.name || (child ? child.name : ''),
      phone: user.phone || '',
      role: user.role,
      childName: child?.name || null,
      academyName: child?.academyName || null
    };
  }

  // ============================================================
  // 원아·보호자 정보 (학부모가 가입 후 반드시 입력)
  // 웹 원장 화면의 [원아 추가] 와 같은 칸, 같은 저장 위치(raw 키)를 쓴다.
  // 보호자2 = 비상연락망: 주보호자가 전화를 받지 못할 때 차량선생님이 연락할 사람
  // ============================================================

  private static parseRawObj(raw: any): Record<string, any> {
    if (typeof raw === 'string') {
      try { return JSON.parse(raw) || {}; } catch { return {}; }
    }
    return raw && typeof raw === 'object' ? { ...raw } : {};
  }

  /** 학부모(또는 학생 본인) 계정에 연결된 원아. studentId 가 있으면 그 원아가 내 아이일 때만 */
  private async findOwnStudent(email: string, studentId?: number) {
    const qb = this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .leftJoinAndSelect('student.studentUser', 'studentUser')
      .leftJoinAndSelect('student.academy', 'academy')
      .where('(parentUser.email = :email OR studentUser.email = :email)', { email });
    if (studentId) qb.andWhere('student.id = :studentId', { studentId });
    const student = await qb.getOne();
    if (!student) throw new BadRequestException('연결된 원아 정보를 찾을 수 없습니다.');
    return student;
  }

  private childInfoOf(student: Student) {
    const raw = ParentService.parseRawObj(student.raw);
    const guardians = extractAdditionalGuardians(raw);
    const firstAdditional = guardians[0];
    const birthDate = normalizeBirthDate(student.birthDate || raw['생년월일'] || raw['생일']) || student.birthDate || raw['생년월일'] || raw['생일'] || '';
    const derivedAge = deriveAgeFromBirthDate(birthDate) || raw['연령'] || '';

    const info = {
      studentId: student.id,
      name: student.adminDisplayName || student.name,
      academyName: student.academy?.name || raw['유치원명'] || '',
      className: student.className || raw['반명'] || raw['반'] || '',
      gender: student.gender || raw['성별'] || '',
      birthDate,
      age: derivedAge,
      address: raw['주소입력필요'] ? '' : (student.address || ''),
      isNotRiding: !!student.isNotRiding,
      parentName: raw['보호자1 성함'] || raw['보호자 성함'] || raw['학부모성함'] || student.parentUser?.name || '',
      parentRelation: raw['보호자1 관계'] || raw['보호자 관계'] || '',
      parentPhone: raw['보호자1 연락처'] || raw['부모연락처'] || raw['보호자연락처'] || student.parentUser?.phone || student.phone || '',
      parent2Name: firstAdditional?.name || raw['보호자2 성함'] || raw['보호자2성함'] || '',
      parent2Relation: firstAdditional?.relation || raw['보호자2 관계'] || raw['보호자2관계'] || '',
      parent2Phone: firstAdditional?.phone || raw['보호자2 연락처'] || raw['보호자2연락처'] || raw['비상연락처'] || '',
      guardians,
      allergies: student.allergies || raw['알레르기'] || '',
      parentNote: raw['보호자 전달사항'] || '',
    };
    // 반드시 입력해야 하는 칸 (비어 있으면 학부모 앱이 입력 화면을 먼저 보여준다)
    const missing: string[] = [];
    if (!String(info.gender ?? '').trim()) missing.push('성별');
    if (!String(info.birthDate ?? '').trim() && !String(info.age ?? '').trim()) missing.push('생년월일');
    if (!String(info.parentName ?? '').trim()) missing.push('주보호자 성함');
    if (!String(info.parentRelation ?? '').trim()) missing.push('주보호자 관계');
    if (!String(info.parentPhone ?? '').trim()) missing.push('주보호자 연락처');
    if (guardians.length === 0 || (!String(info.parent2Name ?? '').trim() && !String(info.parent2Phone ?? '').trim())) {
      missing.push('보호자 2 (비상연락망)');
    }
    if (!String(info.allergies ?? '').trim()) missing.push('알레르기 (없으면 "없음")');
    if (!info.isNotRiding && !String(info.address ?? '').trim()) missing.push('집 주소');
    return { ...info, missing, isComplete: missing.length === 0 };
  }

  /** 내 아이들의 원아·보호자 정보와 빠진 필수 칸 */
  async getChildInfo(email: string, studentId?: number) {
    if (studentId) return this.childInfoOf(await this.findOwnStudent(email, studentId));
    const students = await this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .leftJoinAndSelect('student.studentUser', 'studentUser')
      .leftJoinAndSelect('student.academy', 'academy')
      .where('parentUser.email = :email OR studentUser.email = :email', { email })
      .getMany();
    return students.map(s => this.childInfoOf(s));
  }

  /**
   * 내 계정에서 자녀 연결 해제. 원아 기록(학원 명단·셔틀 기록)은 그대로 두고 이 학부모 계정과의 연결만 끊는다.
   * 원장님이 다시 연결할 수 있다. 학부모 본인 계정만 가능하다(학생 계정은 불가).
   */
  async unlinkChild(email: string, studentId: number) {
    if (!studentId) throw new BadRequestException('원아를 선택해 주세요.');
    const student = await this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .leftJoinAndSelect('student.studentUser', 'studentUser')
      .leftJoinAndSelect('student.academy', 'academy')
      .where('student.id = :studentId', { studentId })
      .andWhere('LOWER(parentUser.email) = LOWER(:email)', { email })
      .getOne();
    if (!student) throw new BadRequestException('연결된 원아 정보를 찾을 수 없습니다.');
    // 학생 계정이 이미 만들어진 자녀는 해제하면 학생 계정만 남아 앞뒤가 맞지 않는다 → 원장님께 요청하게 한다
    if (student.studentUser) {
      throw new BadRequestException('학생 계정이 연결된 자녀는 직접 해제할 수 없습니다. 원장님께 요청해 주세요.');
    }
    const parentName = student.parentUser?.name || '학부모';
    student.parentUser = null as any;
    // 이메일로 원아를 다시 찾는 보조 경로(raw.email)로 되살아나지 않게 함께 지운다
    const raw = ParentService.parseRawObj(student.raw);
    if (String(raw?.email || '').trim().toLowerCase() === email.trim().toLowerCase()) {
      delete raw.email;
      student.raw = raw;
    }
    await this.studentRepository.save(student);
    // 원장님이 모르고 지나가지 않게 알림을 남긴다 (실수로 해제했을 때 다시 연결할 수 있도록)
    try {
      const noti = this.notificationRepository.create({
        recipient: undefined,
        recipientRole: 'ACADEMY_ADMIN',
        type: 'PARENT_UNLINK',
        academy: student.academy || undefined,
        message: `[연결 해제] ${parentName}님이 ${student.adminDisplayName || student.name} 원아와의 연결을 해제했습니다. 필요하면 원아 정보에서 다시 연결해 주세요.`,
      });
      await this.notificationRepository.save(noti);
    } catch (e) {
      console.error('[unlinkChild] notification error:', e);
    }
    return { success: true, message: '자녀 연결을 해제했습니다.' };
  }

  /** 원아·보호자 정보 저장 (웹과 같은 raw 키에 쓴다) */
  async updateChildInfo(email: string, data: any) {
    const student = await this.findOwnStudent(email, Number(data?.studentId) || undefined);
    const raw = ParentService.parseRawObj(student.raw);
    const clean = (v: any) => (v === undefined || v === null ? undefined : String(v).trim());
    const phoneOk = (v: string) => /^[0-9+\-\s()]{8,20}$/.test(v);

    const gender = clean(data.gender);
    const birthDateRaw = clean(data.birthDate);
    const age = clean(data.age);
    const parentName = clean(data.parentName);
    const parentRelation = clean(data.parentRelation);
    const parentPhone = clean(data.parentPhone);
    const parent2Name = clean(data.parent2Name);
    const parent2Relation = clean(data.parent2Relation);
    const parent2Phone = clean(data.parent2Phone);
    const allergies = clean(data.allergies);
    const parentNote = clean(data.parentNote);
    const address = clean(data.address);

    if (parentPhone && !phoneOk(parentPhone)) throw new BadRequestException('주보호자 연락처 형식을 확인해 주세요.');

    if (Array.isArray(data.guardians)) {
      const normalizedList: GuardianEntry[] = data.guardians
        .map((g: any) => ({
          relation: String(g?.relation || '').trim(),
          name: String(g?.name || '').trim(),
          phone: String(g?.phone || '').trim(),
        }))
        .filter((g: GuardianEntry) => g.name.length > 0 || g.phone.length > 0);
      for (let i = 0; i < normalizedList.length; i++) {
        const g = normalizedList[i];
        if (g.phone && !phoneOk(g.phone)) {
          throw new BadRequestException(`보호자 ${i + 2} 연락처 형식을 확인해 주세요.`);
        }
      }
      syncGuardiansToRaw(raw, normalizedList);
    } else {
      if (parent2Phone && !phoneOk(parent2Phone)) throw new BadRequestException('비상연락망 연락처 형식을 확인해 주세요.');
      if (parentPhone && parent2Phone && parentPhone.replace(/\D/g, '') === parent2Phone.replace(/\D/g, '')) {
        throw new BadRequestException('비상연락망은 주보호자와 다른 번호로 입력해 주세요.');
      }
      if (parent2Name !== undefined || parent2Relation !== undefined || parent2Phone !== undefined) {
        const existing = extractAdditionalGuardians(raw);
        const first: GuardianEntry = {
          relation: parent2Relation ?? existing[0]?.relation ?? '',
          name: parent2Name ?? existing[0]?.name ?? '',
          phone: parent2Phone ?? existing[0]?.phone ?? '',
        };
        const rest = existing.slice(1);
        syncGuardiansToRaw(raw, [first, ...rest]);
      }
    }

    if (gender !== undefined) { student.gender = gender; raw['성별'] = gender; }
    if (birthDateRaw !== undefined) {
      const normBirth = normalizeBirthDate(birthDateRaw) || birthDateRaw;
      student.birthDate = normBirth;
      raw['생년월일'] = normBirth;
      const derivedAge = deriveAgeFromBirthDate(normBirth);
      if (derivedAge) raw['연령'] = derivedAge;
    } else if (age !== undefined) {
      raw['연령'] = age;
    }
    if (parentName !== undefined) {
      raw['보호자 성함'] = parentName; raw['보호자성함'] = parentName;
      raw['학부모성함'] = parentName; raw['보호자1 성함'] = parentName;
    }
    if (parentRelation !== undefined) { raw['보호자 관계'] = parentRelation; raw['보호자1 관계'] = parentRelation; }
    if (parentPhone !== undefined) {
      student.phone = parentPhone;
      raw['부모연락처'] = parentPhone; raw['보호자연락처'] = parentPhone;
      raw['학부모연락처'] = parentPhone; raw['연락처'] = parentPhone; raw['보호자1 연락처'] = parentPhone;
    }
    if (allergies !== undefined) { student.allergies = allergies; raw['알레르기'] = allergies; }
    if (parentNote !== undefined) raw['보호자 전달사항'] = parentNote;

    // 집 주소는 아직 없을 때만 학부모가 입력한다. 이미 있는 주소를 바꾸는 것은 노선이 바뀌므로 '탑승지 변경 신청'으로 한다.
    const hasAddress = !!student.address && !raw['주소입력필요'];
    if (address && !hasAddress) {
      student.address = address;
      raw['주소'] = address;
      try {
        const coords = await this.routingService.geocodeAddress(address);
        if (coords) {
          student.latitude = coords.lat as any;
          student.longitude = coords.lng as any;
          delete raw['주소입력필요'];
        }
      } catch {
        // 좌표를 못 찾아도 주소는 저장한다. 원장 웹에서 위치를 다시 잡을 수 있다.
      }
    }

    student.raw = raw;
    await this.studentRepository.save(student);

    // 주보호자 연락처는 학부모 계정 전화번호와 맞춘다
    if (parentPhone && student.parentUser && student.parentUser.email === email && student.parentUser.phone !== parentPhone) {
      student.parentUser.phone = parentPhone;
      await this.userRepository.save(student.parentUser);
    }

    return { success: true, message: '원아·보호자 정보가 저장되었습니다.', ...this.childInfoOf(student) };
  }

  async updatePhone(email: string, phone: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('사용자를 찾을 수 없습니다.');
    const cleanedPhone = (phone || '').trim();
    if (!cleanedPhone) throw new BadRequestException('전화번호를 입력해주세요.');

    user.phone = cleanedPhone;
    await this.userRepository.save(user);

    // 모든 연결 자녀 정보에도 보호자1 연락처 동기화
    const students = await this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .where('parentUser.email = :email', { email })
      .getMany();

    for (const student of students) {
      let rawObj: any = student.raw;
      if (typeof rawObj === 'string') {
        try { rawObj = JSON.parse(rawObj); } catch (e) { rawObj = {}; }
      }
      if (!rawObj || typeof rawObj !== 'object') rawObj = {};
      student.phone = cleanedPhone;
      rawObj['보호자1 연락처'] = cleanedPhone;
      rawObj['부모연락처'] = cleanedPhone;
      rawObj['보호자연락처'] = cleanedPhone;
      rawObj['연락처'] = cleanedPhone;
      student.raw = rawObj;
      await this.studentRepository.save(student);
    }

    return { success: true, phone: cleanedPhone, message: '전화번호가 성공적으로 변경되었습니다.' };
  }

  async changePassword(email: string, currentPass: string, newPass: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('사용자를 찾을 수 없습니다.');

    if (!currentPass || !newPass) {
      throw new BadRequestException('현재 비밀번호와 새 비밀번호를 모두 입력해주세요.');
    }

    const isMatch = await bcrypt.compare(currentPass, user.passwordHash);
    if (!isMatch) {
      throw new BadRequestException('현재 비밀번호가 일치하지 않습니다.');
    }

    if (newPass.length < 6) {
      throw new BadRequestException('새 비밀번호는 최소 6자 이상이어야 합니다.');
    }

    user.passwordHash = await bcrypt.hash(newPass, 10);
    await this.userRepository.save(user);

    return { success: true, message: '비밀번호가 성공적으로 변경되었습니다.' };
  }

  /**
   * 자녀의 학생 계정을 만들 초대 코드를 발급한다. (학부모 전용)
   * - 만 14세 미만 자녀의 가입이라 학부모가 동의해야 발급된다. 동의한 시각을 남긴다.
   * - 내 자녀가 아니거나, 이미 학생 계정이 연결된 자녀는 발급하지 않는다.
   * - 새로 발급하면 아직 안 쓴 예전 코드는 못 쓰게 된다.
   */
  async issueStudentInvite(email: string, studentId: number | undefined, consent: boolean) {
    if (!consent) throw new BadRequestException('자녀의 학생 계정 가입에 대한 보호자 동의가 필요합니다.');
    const parent = await this.userRepository.findOne({ where: { email } });
    if (!parent || (parent.role as string) !== 'PARENT') {
      throw new ForbiddenException('학부모 계정만 자녀의 학생 계정을 만들 수 있습니다.');
    }
    const children = await this.studentRepository.find({
      where: { parentUser: { id: parent.id } },
      relations: { studentUser: true, academy: true },
    });
    if (children.length === 0) throw new BadRequestException('연결된 자녀 정보가 없습니다.');
    const child = studentId != null
      ? children.find(c => c.id === Number(studentId))
      : (children.length === 1 ? children[0] : undefined);
    if (!child) {
      throw new BadRequestException(studentId != null ? '내 자녀가 아닙니다.' : '학생 계정을 만들 자녀를 선택해 주세요.');
    }
    if (child.studentUser) throw new ConflictException('이미 학생 계정이 연결되어 있습니다.');
    // 학부모 초대 코드로 학생 계정을 만드는 것은 초등 학원만 쓴다. (중·고등 학생은 직접 가입, 유치원은 학생 앱이 없다)
    if (child.academy?.educationLevel !== 'ELEMENTARY') {
      throw new BadRequestException('학생 앱 초대 코드는 초등 학원에서만 만들 수 있습니다.');
    }

    await this.studentInviteRepository.delete({ studentId: child.id, usedAt: IsNull() });
    const now = new Date();
    let saved: StudentInvite | null = null;
    for (let attempt = 0; attempt < 5 && !saved; attempt++) {
      try {
        saved = await this.studentInviteRepository.save(this.studentInviteRepository.create({
          studentId: child.id,
          parentUserId: parent.id,
          code: generateInviteCode(),
          expiresAt: inviteExpiresAt(now),
          consentAt: now,
          usedAt: null,
          usedByUserId: null,
        }));
      } catch {
        // 같은 코드가 이미 있으면(드문 경우) 다시 만든다
      }
    }
    if (!saved) throw new BadRequestException('초대 코드를 만들지 못했습니다. 잠시 뒤 다시 시도해 주세요.');
    return {
      studentId: child.id,
      studentName: child.adminDisplayName || child.name,
      code: saved.code,
      expiresAt: saved.expiresAt,
    };
  }

  /** 자녀별 학생 계정 상태 (연결 여부, 발급해 둔 코드) — 학부모 본인 자녀만 */
  async getStudentInviteStatus(email: string) {
    const parent = await this.userRepository.findOne({ where: { email } });
    if (!parent || (parent.role as string) !== 'PARENT') {
      throw new ForbiddenException('학부모 계정만 볼 수 있습니다.');
    }
    const children = await this.studentRepository.find({
      where: { parentUser: { id: parent.id } },
      relations: { studentUser: true },
    });
    const now = Date.now();
    return Promise.all(children.map(async c => {
      const invite = await this.studentInviteRepository.findOne({
        where: { studentId: c.id, usedAt: IsNull() },
        order: { id: 'DESC' },
      });
      const active = invite && new Date(invite.expiresAt).getTime() > now ? invite : null;
      return {
        studentId: c.id,
        studentName: c.adminDisplayName || c.name,
        linked: !!c.studentUser,
        studentLoginId: c.studentUser?.email ?? null,
        activeInvite: active ? { code: active.code, expiresAt: active.expiresAt } : null,
      };
    }));
  }

  async getClassBoard(email: string, postType?: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) return [];

    let student = await this.studentRepository.createQueryBuilder('student')
      .leftJoinAndSelect('student.parentUser', 'parentUser')
      .leftJoinAndSelect('student.studentUser', 'studentUser')
      .leftJoinAndSelect('student.academy', 'academy')
      .where('parentUser.id = :uid OR studentUser.id = :uid OR parentUser.email = :email OR studentUser.email = :email', { uid: user.id, email })
      .getOne();

    if (!student) {
      student = await this.findStudentByEmailFallback(email, { academy: true });
    }

    // 학원이 정해지지 않은 계정은 다른 학원의 글을 보지 못하게 빈 목록을 준다 (예전에는 1번 학원으로 대신해 노출될 수 있었다)
    const academyId = student?.academy?.id || user.academyId;
    if (!academyId) return [];

    // 다자녀: 내 아이들이 속한 모든 반의 글 + 전체 공개 + 내 아이 1:1 개별 알림장
    const classNames: string[] = [];
    const linkedStudentIds: number[] = [];
    if (student) {
      const [linked, studentIds] = await Promise.all([
        getLinkedClassNames(this.studentRepository, user.id),
        getLinkedStudentIds(this.studentRepository, user.id),
      ]);
      classNames.push(...linked);
      linkedStudentIds.push(...studentIds);
      if (classNames.length === 0) {
        const own = getStudentClassName(student);
        if (own) classNames.push(own);
      }
      if (student.id && !linkedStudentIds.includes(student.id)) {
        linkedStudentIds.push(student.id);
      }
    }

    const qb = this.boardPostRepository.createQueryBuilder('post')
      .leftJoinAndSelect('post.comments', 'comment')
      .where('post.academyId = :aid', { aid: academyId });

    applyBoardVisibility(qb, classNames, 'post', { studentIds: linkedStudentIds });

    if (postType && postType !== 'ALL') {
      qb.andWhere('post.postType = :postType', { postType });
    }

    qb.orderBy('post.createdAt', 'DESC')
      .addOrderBy('comment.createdAt', 'ASC');

    const posts = await qb.getMany();

    // 내가 이미 읽은 글 (다른 학부모의 읽음 여부는 알려 주지 않는다)
    const myReadIds = new Set<number>();
    if (posts.length > 0) {
      const reads = await this.boardPostReadRepository.find({ where: { userId: user.id, postId: In(posts.map(p => p.id)) } });
      reads.forEach(r => myReadIds.add(r.postId));
    }

    const authorUserIds = posts.map(p => p.authorUserId).filter(Boolean);
    const roleMap = new Map<number, string>();
    if (authorUserIds.length > 0) {
      const authorUsers = await this.userRepository.find({ where: { id: In(authorUserIds) } });
      for (const u of authorUsers) {
        roleMap.set(u.id, u.role);
      }
    }

    return Promise.all(posts.map(async p => {
      const resolvedImageUrl = await resolveMediaRef(p.imageUrl);
      const resolvedImages = await resolveMediaRefs(p.images);
      const effectiveRole = (p.authorUserId && roleMap.get(p.authorUserId)) || p.authorRole;
      return {
        id: p.id,
        title: p.title,
        content: p.content,
        postType: p.postType || 'POST',
        visibility: p.visibility || 'ALL',
        targetStudentId: p.targetStudentId ?? null,
        targetStudentName: p.targetStudentName ?? null,
        imageUrl: resolvedImageUrl,
        images: resolvedImages,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        authorName: p.authorName,
        authorRole: effectiveRole,
        targetClass: p.targetClass,
        className: p.className || p.targetClass,
        likeCount: p.likeCount || 0,
        likedUserIds: p.likedUserIds || [],
        commentCount: p.comments?.length || 0,
        comments: p.comments || [],
        isRead: myReadIds.has(p.id),
      };
    }));
  }
}
