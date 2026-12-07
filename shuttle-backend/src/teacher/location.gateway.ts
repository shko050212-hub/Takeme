import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RoutingService } from '../routing/routing.service';
import { Vehicle } from '../entities/vehicle.entity';
import { Student } from '../entities/student.entity';
import { User } from '../entities/user.entity';
import { ApprovalRequest } from '../entities/approval-request.entity';
import { JwtPayload } from '../auth/auth-user.decorator';

const SUPER_ADMIN_ROOM = 'super_admin';
const ADMIN_ROLES = new Set(['ACADEMY_ADMIN', 'DESK_STAFF', 'SUPER_ADMIN']);
const STAFF_ROLES = new Set(['DRIVER', 'TEACHER', 'HOMEROOM_TEACHER', 'SHUTTLE_TEACHER']);
/** 원장·데스크 방: 신청 접수, 결재 결과 같은 관리 알림 */
const academyAdminRoom = (academyId: number) => `academy_admin_${academyId}`;
/** 교직원 방(원장·데스크·기사·교사): 노선 변경, 운행 상태, 출석 제출 */
const academyStaffRoom = (academyId: number) => `academy_staff_${academyId}`;

@WebSocketGateway({ cors: { origin: '*' } })
export class LocationGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  // Track active operating vehicles in memory: vehicleId -> isOperating
  public operatingVehicles: Map<number, boolean> = new Map();
  // 운행 종료 직후 늦게 도착하는 GPS 패킷이 차량을 다시 '운행 중'으로 부활시키지 않도록 마지막 종료 시각 기록
  private recentStopAt: Map<number, number> = new Map();
  // 최신 버스 위치 메모리 캐시: vehicleId -> latest payload (학부모용, nextStopName 제외)
  public latestVehicleLocations: Map<number, any> = new Map();
  // 최신 버스 위치 교직원용 캐시: vehicleId -> nextStopName/ETA 포함
  public latestStaffVehicleLocations: Map<number, any> = new Map();
  /** 기사 앱이 정한 정류장 방문 순서(원아 번호 목록). 운행 중 학부모 지도의 번호표에 쓴다. */
  public latestStopOrders: Map<number, number[]> = new Map();

  constructor(
    private readonly routingService: RoutingService,
    private readonly jwtService: JwtService,
    @InjectRepository(Vehicle) private readonly vehicleRepository: Repository<Vehicle>,
    @InjectRepository(Student) private readonly studentRepository: Repository<Student>,
    @InjectRepository(User) private readonly userRepository: Repository<User>,
    @InjectRepository(ApprovalRequest) private readonly approvalRepository: Repository<ApprovalRequest>,
  ) {
    this.routingService.registerRouteUpdateNotifier((academyId, message) => {
      if (message) {
        this.broadcastTeacherPush(message, academyId);
      }
      this.broadcastRouteUpdated(academyId);
    });
  }

  afterInit(_server: Server) {
    // 노선 변경 알림은 생성자에서 등록한 notifier(교직원 방에만 전송)를 그대로 쓴다.
    // 예전에는 여기서 한 번 더 등록해(앞의 것을 덮어씀) 원아 이름이 담긴 메시지를 기관 전체(학부모 포함)로 보냈다.
  }

  /**
   * 소켓 신원 확인. 운행 중 앱이 다시 연결될 때 로그인 토큰이 막 만료됐을 수 있으므로,
   * 서명이 맞고 만료된 지 12시간 이내면 신원 확인에는 그대로 쓴다(HTTP API 는 기존대로 만료 토큰을 거부).
   */
  private async verifyTokenForSocket(token: string): Promise<JwtPayload> {
    try {
      return await this.jwtService.verifyAsync<JwtPayload>(token);
    } catch (e: any) {
      if (e?.name !== 'TokenExpiredError') throw e;
      const payload = await this.jwtService.verifyAsync<JwtPayload & { exp?: number }>(token, { ignoreExpiration: true });
      const expiredSec = payload.exp ? Date.now() / 1000 - payload.exp : Infinity;
      if (expiredSec > 12 * 3600) throw e;
      return payload;
    }
  }

  /** 그 차량을 운행하는 사람인지: 차량 기사·차량선생님, 그 기관 원장·데스크, 통합 관리자 */
  private async canControlVehicle(client: Socket, vehicleId: number): Promise<boolean> {
    let user = client.data.user as JwtPayload | undefined;
    if (!user?.sub) {
      const token =
        (client.handshake.auth?.token as string | undefined) ||
        (client.handshake.query?.token as string | undefined);
      if (token) {
        try {
          user = await this.verifyTokenForSocket(token);
          client.data.user = user;
        } catch (_) {}
      }
    }
    if (!user?.sub || !vehicleId) return false;
    const allowed: Set<number> = client.data.allowedSend || (client.data.allowedSend = new Set<number>());
    if (allowed.has(vehicleId)) return true;
    let ok = user.role === 'SUPER_ADMIN';
    if (!ok) {
      const v = await this.vehicleRepository.findOne({
        where: { id: vehicleId },
        relations: { driverUser: true, teacherUser: true, academy: true },
      });
      if (v) {
        ok =
          v.driverUser?.id === user.sub ||
          v.teacherUser?.id === user.sub ||
          (ADMIN_ROLES.has(String(user.role)) && !!user.academyId && v.academy?.id === Number(user.academyId));
      }
    }
    if (ok) allowed.add(vehicleId);
    return ok;
  }

  /** 그 차량의 실시간 위치를 볼 수 있는지: 운행하는 사람, 같은 기관 교직원, 그 차를 타는 아이의 학부모·학생 */
  private async canWatchVehicle(client: Socket, vehicleId: number): Promise<boolean> {
    const user = client.data.user as JwtPayload | undefined;
    if (!user?.sub || !vehicleId) return false;
    const allowed: Set<number> = client.data.allowedJoin || (client.data.allowedJoin = new Set<number>());
    if (allowed.has(vehicleId)) return true;
    let ok = await this.canControlVehicle(client, vehicleId);
    const role = String(user.role);
    if (!ok && (ADMIN_ROLES.has(role) || STAFF_ROLES.has(role)) && user.academyId) {
      const v = await this.vehicleRepository.findOne({ where: { id: vehicleId }, relations: { academy: true } });
      ok = v?.academy?.id === Number(user.academyId);
    }
    if (!ok && (role === 'PARENT' || role === 'STUDENT')) {
      const count = await this.studentRepository
        .createQueryBuilder('s')
        .leftJoin('s.parentUser', 'p')
        .leftJoin('s.studentUser', 'u')
        .leftJoin('s.assignedVehicle', 'av')
        .leftJoin('s.assignedDepartureVehicle', 'dv')
        .where('(p.id = :uid OR u.id = :uid)', { uid: user.sub })
        .andWhere('(av.id = :vid OR dv.id = :vid)', { vid: vehicleId })
        .getCount();
      ok = count > 0;

      // 정규 배정 차량이 아니더라도 오늘 하루 탑승 또는 차량 변동 신청(승인/대기) 내역이 있는지 확인
      if (!ok && this.approvalRepository) {
        const todayKst = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
        const appCount = await this.approvalRepository
          .createQueryBuilder('ar')
          .innerJoin('ar.student', 's')
          .leftJoin('s.parentUser', 'p')
          .leftJoin('s.studentUser', 'u')
          .innerJoin('ar.targetVehicle', 'tv')
          .where('(p.id = :uid OR u.id = :uid)', { uid: user.sub })
          .andWhere('tv.id = :vid', { vid: vehicleId })
          .andWhere('ar.targetDate = :today', { today: todayKst })
          .andWhere('ar.status IN (:...statuses)', { statuses: ['APPROVED', 'PENDING'] })
          .getCount();
        ok = appCount > 0;
      }
    }
    if (ok) allowed.add(vehicleId);
    return ok;
  }

  /** 역할별 소켓 방에 넣는다. 원아 이름이 담긴 알림은 기관 전체 방이 아니라 이 방들로만 보낸다. */
  private joinRoleRooms(client: Socket, user?: JwtPayload | null) {
    if (!user) return;
    const role = String(user.role || '');
    if (role === 'SUPER_ADMIN') client.join(SUPER_ADMIN_ROOM);
    const academyId = user.academyId ? Number(user.academyId) : null;
    if (!academyId) return;
    if (ADMIN_ROLES.has(role) || role === 'SUPER_ADMIN') client.join(academyAdminRoom(academyId));
    if (ADMIN_ROLES.has(role) || STAFF_ROLES.has(role) || role === 'SUPER_ADMIN') client.join(academyStaffRoom(academyId));
  }

  /** 차량에 배정된 기사·지도교사 개인 방으로 보낸다(차량 방에는 학부모도 들어오므로 원아 정보는 보내지 않는다). */
  private async emitToVehicleStaff(vehicleId: number, event: string, payload: any) {
    if (!this.server || !vehicleId) return;
    const v = await this.vehicleRepository.findOne({
      where: { id: vehicleId },
      relations: { driverUser: true, teacherUser: true },
    });
    const ids = [v?.driverUser?.id, v?.teacherUser?.id].filter(Boolean) as number[];
    for (const uid of new Set(ids)) {
      this.server.to(`user_${uid}`).emit(event, payload);
    }
  }

  /** 지도교사가 원아를 처리했을 때 기사·지도교사 앱의 정류장 목록을 맞추라고 알린다(알림창 없이 내부 신호만). */
  async notifyStopAction(vehicleId: number, payload: { studentId: number; status: string; action: string }) {
    await this.emitToVehicleStaff(vehicleId, 'studentStatusUpdated', { vehicleId, ...payload });
  }

  async handleConnection(client: Socket) {
    const token =
      (client.handshake.auth?.token as string | undefined) ||
      (client.handshake.query?.token as string | undefined);
    client.data.allowedSend = new Set<number>();
    client.data.allowedJoin = new Set<number>();
    if (token) {
      try {
        client.data.user = await this.verifyTokenForSocket(token);
        if (client.data.user?.sub) {
          client.join(`user_${client.data.user.sub}`);
        }
        if (client.data.user?.academyId) {
          client.join(`academy_${client.data.user.academyId}`);
        }
        this.joinRoleRooms(client, client.data.user);
      } catch {
        // Allow unauthenticated connection fallback so telemetry is not blocked
      }
    }
    console.log(`Client connected: ${client.id} (${client.data.user?.email ?? 'anonymous/manager'})`);

    // Send current operation status to the newly connected client
    const statusObj: Record<number, boolean> = {};
    this.operatingVehicles.forEach((val, key) => {
      statusObj[key] = val;
    });
    client.emit('allVehicleOperatingStatus', statusObj);
  }

  handleDisconnect(client: Socket) {
    console.log(`Client disconnected: ${client.id}`);
  }

  /**
   * Broadcast operation status to vehicle room and academy room
   * (server.emit 전체 전송 금지 - 유치원 방 또는 차량 방에만 전송)
   */
  async broadcastOperationStatus(vehicleId: number, isOperating: boolean, busNumber?: string, targetAcademyId?: number) {
    this.operatingVehicles.set(vehicleId, isOperating);
    if (!isOperating) {
      this.recentStopAt.set(vehicleId, Date.now());
      this.latestVehicleLocations.delete(vehicleId);
      this.latestStaffVehicleLocations.delete(vehicleId);
      this.latestStopOrders.delete(vehicleId);
    } else {
      this.recentStopAt.delete(vehicleId);
    }
    await this.vehicleRepository.update({ id: vehicleId }, { isOperating }).catch(() => {});

    const room = `vehicle_${vehicleId}`;
    const payload = {
      vehicleId,
      busNumber,
      isOperating,
      timestamp: new Date().toISOString(),
    };
    if (this.server) {
      let academyId = targetAcademyId;
      if (!academyId) {
        const v = await this.vehicleRepository.findOne({ where: { id: vehicleId }, relations: { academy: true } });
        academyId = v?.academy?.id;
      }

      if (academyId) {
        this.server.to(room).to(academyStaffRoom(academyId)).emit('vehicleOperatingStatus', payload);
      } else {
        this.server.to(room).emit('vehicleOperatingStatus', payload);
      }

      if (isOperating) {
        const lastLoc = this.latestVehicleLocations.get(vehicleId);
        if (lastLoc) {
          this.server.to(room).emit('locationUpdated', lastLoc);
        }
      } else {
        // 운행 종료 시: 차량 방과 교직원 방 모두 버스 위치/경로/순서 제거 브로드캐스트
        const clearTarget = academyId ? this.server.to(room).to(academyStaffRoom(academyId)) : this.server.to(room);
        clearTarget.emit('routePathUpdated', { vehicleId, path: [], progressIndex: 0 });
        clearTarget.emit('stopOrderUpdated', { vehicleId, order: [] });
        clearTarget.emit('locationUpdated', { vehicleId, lat: null, lng: null, isOperating: false, isStaffPayload: true, nextStopName: null });
      }
    }
  }

  /**
   * Broadcast attendance submission ONLY to academy room: academy_{id}
   * (server.emit 전체 전송 금지)
   */
  broadcastAttendanceSubmitted(academyId: number, data: any) {
    if (!this.server || !academyId) return;
    this.server.to(academyStaffRoom(academyId)).emit('attendanceSubmitted', data);
  }

  /**
   * Broadcast change request creation to academy room: academy_{id}
   * (server.emit 전체 전송 금지)
   */
  broadcastChangeRequestCreated(academyId: number, data: any) {
    if (!this.server || !academyId) return;
    // 관리자(원장·데스크) 및 교직원/교사에게만 전송 (학부모가 참여하는 academy_{id}/vehicle_{id}로 타 원아 PII 유출 차단, 체이닝으로 중복 방지)
    this.server
      .to(academyAdminRoom(academyId))
      .to(academyStaffRoom(academyId))
      .emit('changeRequestCreated', data);
    this.server
      .to(academyAdminRoom(academyId))
      .to(academyStaffRoom(academyId))
      .emit('studentStatusChanged', data);

    const vId = data.vehicleId || data.targetVehicleId;
    if (vId) {
      // 차량 방에는 원아 PII 없는 경로 갱신 신호만 전송
      this.server.to(`vehicle_${vId}`).emit('routeNeedsRefresh', { vehicleId: vId });
    }

    const alertPayload = {
      id: data.id,
      category: data.type === 'ABSENCE' ? 'ABSENT' : data.type === 'ONE_TIME_BOARDING' ? 'SHUTTLE_REQUEST' : data.type === 'PICKUP' || data.type === 'INDIVIDUAL_DISMISSAL' ? 'PICKUP' : 'GENERAL',
      title: `[신청 접수] ${data.studentName} ${data.typeKr} 신청`,
      message: `${data.studentName} 원아의 ${data.typeKr} 신청이 접수되었습니다. (적용일: ${data.targetDate})`,
      timestamp: new Date().toISOString(),
      data,
    };
    this.server.to(academyAdminRoom(academyId)).emit('directorAlert', alertPayload);
    this.server.to(SUPER_ADMIN_ROOM).emit('globalDirectorAlert', alertPayload);
  }

  /**
   * Broadcast student status or attendance change directly to staff & vehicles
   */
  broadcastStudentStatusChanged(academyId: number, data: any) {
    if (!this.server || !academyId) return;
    // 교직원/관리자 방에만 원아 상태 변경 전송 (체이닝으로 중복 방지, 학부모 PII 유출 차단)
    this.server
      .to(academyStaffRoom(academyId))
      .to(academyAdminRoom(academyId))
      .emit('studentStatusChanged', data);
    if (data.vehicleId) {
      this.server.to(`vehicle_${data.vehicleId}`).emit('routeNeedsRefresh', { vehicleId: data.vehicleId });
    }
  }

  /**
   * Broadcast change request decision:
   * - to academy room: academy_{id}
   * - to vehicle room: vehicle_{vehicleId} (if vehicle involved)
   * - to user room: user_{parentUserId}
   * (server.emit 전체 전송 금지)
   */
  broadcastChangeRequestDecided(data: {
    academyId: number;
    vehicleId?: number;
    parentUserId?: number;
    request: any;
  }) {
    if (!this.server) return;
    if (data.academyId) {
      this.server
        .to(academyAdminRoom(data.academyId))
        .to(academyStaffRoom(data.academyId))
        .emit('changeRequestDecided', data.request);
      this.server
        .to(academyAdminRoom(data.academyId))
        .to(academyStaffRoom(data.academyId))
        .emit('studentStatusChanged', data.request);

      const studentName = data.request?.student?.adminDisplayName || data.request?.student?.name || '원아';
      const decisionKr = data.request?.decision === 'APPROVED' ? '승인' : '반려';
      const alertPayload = {
        id: data.request?.id,
        category: 'PAYMENT_DECISION',
        title: `[결재 ${decisionKr}] ${studentName} 신청 ${decisionKr}`,
        message: `${studentName} 원아의 통학 신청이 최종 ${decisionKr}되었습니다.`,
        timestamp: new Date().toISOString(),
        data: data.request,
      };
      this.server.to(academyAdminRoom(data.academyId)).emit('directorAlert', alertPayload);
      this.server.to(SUPER_ADMIN_ROOM).emit('globalDirectorAlert', alertPayload);
    }
    if (data.vehicleId) {
      // 경로 새로고침 신호(원아 정보 없음)만 차량 방에, 원아 이름이 담긴 내용은 그 차량 기사·지도교사에게만
      this.server.to(`vehicle_${data.vehicleId}`).emit('routeNeedsRefresh', { vehicleId: data.vehicleId });
      this.server.to(`vehicle_${data.vehicleId}`).emit('routeUpdated', { vehicleId: data.vehicleId });
      void this.emitToVehicleStaff(data.vehicleId, 'changeRequestDecided', data.request);
      const stName = data.request?.studentName || '원아';
      const reqType = data.request?.typeKr || (data.request?.type === 'ABSENCE' || data.request?.type === 'ABSENT' ? '결석' : '통학 변동');
      void this.emitToVehicleStaff(data.vehicleId, 'notificationReceived', {
        type: 'SCHEDULE_CHANGE',
        title: '원아 일정 변동 알림',
        message: `${stName} 원아의 ${reqType} 신청이 처리되었습니다.`,
        request: data.request,
      });
    }
    if (data.parentUserId) {
      this.server.to(`user_${data.parentUserId}`).emit('changeRequestDecided', data.request);
      const stName = data.request?.studentName || '원아';
      const statusKr = data.request?.status === 'APPROVED' ? '승인' : '반려';
      this.server.to(`user_${data.parentUserId}`).emit('notificationReceived', {
        type: 'APPROVAL_RESULT',
        title: '신청 결과 안내',
        message: `${stName} 원아의 신청이 ${statusKr}되었습니다.`,
        request: data.request,
      });
    }
  }

  /**
   * 당일 탑승 신청 취소 시 원장 웹 및 교직원 방에 실시간 통보
   */
  broadcastChangeRequestCancelled(academyId: number, data: { studentId: number; studentName?: string; requestId?: number; boardStatus?: string; isNotRiding?: boolean }) {
    if (!this.server || !academyId) return;
    this.server
      .to(academyAdminRoom(academyId))
      .to(academyStaffRoom(academyId))
      .emit('changeRequestCancelled', data);
    this.server
      .to(academyAdminRoom(academyId))
      .to(academyStaffRoom(academyId))
      .emit('studentStatusChanged', data);
    this.broadcastRouteUpdated(academyId);
  }

  /**
   * 새 사진 업로드 알림 (기관 소켓 방 academy_{id})
   */
  broadcastMediaUploaded(academyId: number, mediaAsset: any) {
    if (!this.server || !academyId) return;
    this.server.to(`academy_${academyId}`).emit('mediaUploaded', mediaAsset);
  }

  /**
   * 사진 삭제 알림 (기관 소켓 방 academy_{id})
   */
  broadcastMediaDeleted(academyId: number, mediaId: number) {
    if (!this.server || !academyId) return;
    this.server.to(`academy_${academyId}`).emit('mediaDeleted', { id: mediaId });
  }

  /** 경로/탑승지/유치원 변경 알림 (해당 기관 방에만 전송 — 중복 방 수신 방지) */
  broadcastRouteUpdated(academyId?: number) {
    if (this.server && academyId) {
      this.server
        .to(academyStaffRoom(academyId))
        .to(academyAdminRoom(academyId))
        .to(`academy_${academyId}`)
        .emit('routeUpdated', {
          academyId,
          timestamp: new Date().toISOString(),
        });
    }
  }

  /** 원장 웹에서 탑승지 추가/삭제 시 차량선생님에게 푸시 알림 전송 (해당 기관 방에만 전송) */
  broadcastTeacherPush(message: string, academyId?: number) {
    if (this.server && academyId) {
      this.server.to(academyStaffRoom(academyId)).emit('teacherPush', {
        message,
        academyId,
        timestamp: new Date().toISOString(),
      });
    }
  }

  /** 차량선생님이 탑승 완료 후 기사 앱에 "출발하셔도 됩니다" 신호 전송 (해당 차량 방에만 전송) */
  broadcastDepartSignal(vehicleId: number, stopName?: string) {
    const cleanStopName = stopName && stopName.trim().length > 0 ? stopName.trim() : null;
    const payload = {
      vehicleId,
      stopName: cleanStopName,
      message: '출발하셔도 됩니다',
      timestamp: new Date().toISOString(),
    };
    if (this.server) {
      // 학부모가 포함된 vehicle_{id} 대신 해당 차량 기사·차량교사에게만 전송
      void this.emitToVehicleStaff(vehicleId, 'driverDepartSignal', payload);
    }
  }

  /** 원아 탑승/하차/결석 실시간 상태 브로드캐스트 (학부모 개인 방 + 교직원 방) */
  async broadcastChildBoardStatus(data: {
    parentUserId?: number;
    studentUserId?: number;
    studentId: number;
    studentName: string;
    boardStatus: string;
    vehicleId?: number;
    busNumber?: string;
    className?: string;
    timestamp?: string;
  }) {
    if (!this.server) return;
    // 차량 방에는 같은 차를 타는 다른 학부모도 들어오므로 보내지 않는다. 그 원아의 학부모와 학생 본인에게만.
    let parentUserId = data.parentUserId;
    let studentUserId = data.studentUserId;
    let academyId: number | null = null;
    let className = data.className || '';
    const st = await this.studentRepository.findOne({
      where: { id: data.studentId },
      relations: { parentUser: true, studentUser: true, academy: true },
    });
    if (st) {
      if (!parentUserId && st.parentUser?.id) parentUserId = st.parentUser.id;
      if (!studentUserId && st.studentUser?.id) studentUserId = st.studentUser.id;
      if (st.academy?.id) academyId = st.academy.id;
      if (!className) className = st.className || '';
    }
    const payload = {
      studentId: data.studentId,
      studentName: data.studentName,
      boardStatus: data.boardStatus,
      vehicleId: data.vehicleId,
      busNumber: data.busNumber || '',
      className,
      timestamp: data.timestamp || new Date().toISOString(),
    };
    for (const uid of new Set([parentUserId, studentUserId].filter(Boolean) as number[])) {
      this.server.to(`user_${uid}`).emit('childBoardStatusChanged', payload);
    }
    // 원장 웹 및 교직원 실시간 동기화를 위해 원장/교직원 방에도 브로드캐스트 (체이닝으로 중복 수신 방지)
    if (academyId) {
      this.server
        .to(academyAdminRoom(academyId))
        .to(academyStaffRoom(academyId))
        .emit('childBoardStatusChanged', payload);
    }
  }

  /** 차량 배정 원아 전원 탑승 완료 실시간 알림 (원장·담임 웹 + 기사용 앱 실시간 TTS 및 출발 안내) */
  async broadcastAllStudentsBoarded(data: {
    academyId: number;
    vehicleId: number;
    vehicleName: string;
    totalCount: number;
    direction?: string;
    classNames?: string[];
  }) {
    if (!this.server) return;

    const label = data.direction === 'AFTERNOON' ? '하원' : '등원';

    // 1. 원장님 및 담임교사 실시간 알림 (체이닝으로 중복 수신 방지)
    const alertPayload = {
      id: `all_boarded_${data.vehicleId}_${Date.now()}`,
      category: 'ALL_BOARDED',
      title: `[${label} 전원 탑승 완료] ${data.vehicleName}`,
      message: `${data.vehicleName} (${data.totalCount}명) 원아 전원 탑승이 완료되었습니다.`,
      timestamp: new Date().toISOString(),
      data,
    };
    const allBoardedPayload = {
      ...data,
      busNumber: data.vehicleName,
      title: alertPayload.title,
      message: alertPayload.message,
      timestamp: alertPayload.timestamp,
    };
    if (data.academyId) {
      this.server
        .to(academyAdminRoom(data.academyId))
        .to(academyStaffRoom(data.academyId))
        .emit('directorAlert', alertPayload);
      this.server
        .to(academyStaffRoom(data.academyId))
        .to(academyAdminRoom(data.academyId))
        .emit('allStudentsBoarded', allBoardedPayload);
      this.server.to(SUPER_ADMIN_ROOM).emit('globalDirectorAlert', alertPayload);
    }

    // 2. 기사용 앱 전용 알림: 해당 차량 기사·차량교사에게만 TTS 음성 및 출발 신호 전송 (학부모 노출 및 중복 emit 차단)
    if (data.vehicleId) {
      void this.emitToVehicleStaff(data.vehicleId, 'driverTTS', {
        vehicleId: data.vehicleId,
        message: `${data.vehicleName} 모든 원아가 탑승을 완료했습니다. 안전 운행해 주세요.`,
      });
      void this.emitToVehicleStaff(data.vehicleId, 'driverDepartSignal', {
        vehicleId: data.vehicleId,
        isAllBoarded: true,
        message: `${label} 전원 탑승 완료 (${data.totalCount}명)! 출발하셔도 됩니다.`,
        direction: data.direction,
      });
    }
  }

  @SubscribeMessage('joinVehicleRoom')
  async handleJoinVehicleRoom(
    @MessageBody() data: { vehicleId: number },
    @ConnectedSocket() client: Socket,
  ) {
    const vehicleId = Number(data?.vehicleId);
    if (!vehicleId) return;

    // 그 차와 관계있는 사람만 차량 방(실시간 위치)에 들어올 수 있다
    if (!(await this.canWatchVehicle(client, vehicleId))) {
      console.warn(`[joinVehicleRoom] 거부: ${client.id} (user ${client.data.user?.sub ?? '없음'}) → vehicle ${vehicleId}`);
      return { success: false, message: '이 차량의 위치를 볼 수 있는 계정이 아닙니다.' };
    }

    const room = `vehicle_${vehicleId}`;
    client.join(room);
    console.log(`Client ${client.id} joined room ${room}`);

    // If vehicle is currently operating, inform client immediately
    let isOp = this.operatingVehicles.get(vehicleId);
    if (isOp === undefined) {
      const v = await this.vehicleRepository.findOne({ where: { id: vehicleId } });
      isOp = !!v?.isOperating;
      this.operatingVehicles.set(vehicleId, isOp);
    }
    // initial: 방에 들어올 때 알려주는 '현재 상태'. 앱은 이것으로 '운행 시작' 푸시를 띄우지 않는다.
    client.emit('vehicleOperatingStatus', {
      vehicleId,
      isOperating: isOp,
      initial: true,
      timestamp: new Date().toISOString(),
    });

    // 현재 운행 중일 때만 캐시된 최신 버스 위치 전송 (운행 종료된 버스가 유령 마커로 뜨는 버그 방지)
    if (isOp) {
      const lastLoc = this.latestVehicleLocations.get(vehicleId);
      if (lastLoc) {
        client.emit('locationUpdated', lastLoc);
      }
      const lastOrder = this.latestStopOrders.get(vehicleId);
      if (lastOrder) {
        client.emit('stopOrderUpdated', { vehicleId, order: lastOrder });
      }
    }
  }

  @SubscribeMessage('leaveVehicleRoom')
  handleLeaveVehicleRoom(
    @MessageBody() data: { vehicleId: number },
    @ConnectedSocket() client: Socket,
  ) {
    if (data?.vehicleId) client.leave(`vehicle_${data.vehicleId}`);
  }

  @SubscribeMessage('joinAcademyRoom')
  async handleJoinAcademyRoom(
    @MessageBody() data: { academyId?: number; token?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const token =
      data?.token ||
      (client.handshake.auth?.token as string | undefined) ||
      (client.handshake.query?.token as string | undefined);

    let user = client.data.user;
    if (!user && token) {
      try {
        user = await this.jwtService.verifyAsync<JwtPayload>(token);
        client.data.user = user;
      } catch (_) {}
    }

    if (!user) {
      console.warn(`[joinAcademyRoom] Unauthorized join attempt: ${client.id}`);
      return { success: false, message: '인증 토큰이 필요합니다.' };
    }

    let academyId: number | undefined;
    // 타 기관 소켓 방 무단 입장 방지: SUPER_ADMIN만 data.academyId 지정 허용
    if (user.role === 'SUPER_ADMIN' && data?.academyId && !isNaN(Number(data.academyId))) {
      academyId = Number(data.academyId);
    } else if (user.academyId) {
      academyId = Number(user.academyId);
    } else if (user.email) {
      const dbUser = await this.userRepository.findOne({
        where: { email: user.email },
        relations: { academy: true }
      });
      if (dbUser?.academyId || dbUser?.academy?.id) {
        academyId = Number(dbUser.academyId || dbUser.academy.id);
      } else if (dbUser) {
        const st = await this.studentRepository.findOne({
          where: [{ parentUser: { id: dbUser.id } }, { studentUser: { id: dbUser.id } }],
          relations: { academy: true },
        });
        if (st?.academy?.id) {
          academyId = st.academy.id;
        } else {
          const vh = await this.vehicleRepository.findOne({
            where: [{ driverUser: { id: dbUser.id } }, { teacherUser: { id: dbUser.id } }],
            relations: { academy: true },
          });
          if (vh?.academy?.id) {
            academyId = vh.academy.id;
          }
        }
      }
    }

    if (!academyId) {
      if (user?.role === 'SUPER_ADMIN') {
        const firstAcademy = await this.userRepository.manager.query(`SELECT id FROM academies ORDER BY id ASC LIMIT 1`);
        if (firstAcademy && firstAcademy.length > 0) {
          academyId = Number(firstAcademy[0].id);
        }
      }
      if (!academyId) {
        console.warn(`[joinAcademyRoom] Academy not found for client: ${client.id}`);
        return { success: false, message: '유효한 유치원 정보가 없습니다.' };
      }
    }

    const room = `academy_${academyId}`;
    client.join(room);
    if (user?.sub) {
      client.join(`user_${user.sub}`);
    }
    this.joinRoleRooms(client, { ...user, academyId });
    if (user?.role === 'SUPER_ADMIN' || ADMIN_ROLES.has(String(user?.role))) {
      client.join(academyAdminRoom(academyId));
      client.join(academyStaffRoom(academyId));
    }
    console.log(`Client ${client.id} joined academy room: ${room}`);
    return { success: true, room, academyId };
  }

  @SubscribeMessage('leaveAcademyRoom')
  handleLeaveAcademyRoom(
    @MessageBody() data: { academyId: number },
    @ConnectedSocket() client: Socket,
  ) {
    if (data?.academyId) client.leave(`academy_${data.academyId}`);
  }

  /** 기사 앱이 정류장 방문 순서(원아 번호 목록)를 보내면 차량 방(학부모)에 그대로 전달한다. 이름은 담지 않는다. */
  @SubscribeMessage('driverStopOrder')
  async handleDriverStopOrder(
    @MessageBody() data: { vehicleId: number; order: number[] },
    @ConnectedSocket() client: Socket,
  ) {
    const vehicleId = Number(data?.vehicleId);
    if (!vehicleId || !Array.isArray(data?.order)) return;
    if (!(await this.canControlVehicle(client, vehicleId))) return; // 그 차를 운행하는 사람만
    const order = data.order.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
    this.latestStopOrders.set(vehicleId, order);
    this.server.to(`vehicle_${vehicleId}`).emit('stopOrderUpdated', { vehicleId, order });
  }

  @SubscribeMessage('driverOperationStatus')
  async handleDriverOperationStatus(
    @MessageBody() data: { vehicleId: number; isOperating: boolean },
    @ConnectedSocket() client: Socket,
  ) {
    const vehicleId = Number(data?.vehicleId);
    if (!vehicleId) return;
    if (!(await this.canControlVehicle(client, vehicleId))) return; // 그 차를 운행하는 사람만
    this.broadcastOperationStatus(vehicleId, !!data.isOperating);
  }

  @SubscribeMessage('teacherReadyToDepart')
  async handleTeacherReadyToDepart(
    @MessageBody() data: { vehicleId: number; stopName?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const vehicleId = Number(data?.vehicleId);
    if (!vehicleId) return;
    if (!(await this.canControlVehicle(client, vehicleId))) return; // 그 차의 기사·차량선생님만
    this.broadcastDepartSignal(vehicleId, data?.stopName);
  }

  // 기사 앱이 위치 + 실제 도로 기준 남은 시간(ETA)을 보내면 차량 방 및 대시보드·학부모에게 실시간 전송
  @SubscribeMessage('driverLocationUpdate')
  async handleDriverLocationUpdate(
    @MessageBody()
    data: {
      vehicleId: number;
      lat: number;
      lng: number;
      remainingSeconds?: number;
      remainingMeters?: number;
      nextStopName?: string;
      nextStopStudentId?: number;
      nextStopEtaSeconds?: number;
      speedKmh?: number;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const vehicleId = Number(data?.vehicleId);
    const lat = Number(data?.lat);
    const lng = Number(data?.lng);
    if (!vehicleId || isNaN(lat) || isNaN(lng)) return;
    // 위치는 그 차를 운행하는 사람(기사·차량선생님)만 보낼 수 있다 (가짜 위치 방지)
    if (!(await this.canControlVehicle(client, vehicleId))) return;

    // 운행 종료 직후(15초 이내) 지연 도착한 GPS 패킷이 차량을 다시 '운행 중'으로 부활시키지 않도록 무시
    const stoppedAt = this.recentStopAt.get(vehicleId);
    if (stoppedAt && Date.now() - stoppedAt < 15000 && this.operatingVehicles.get(vehicleId) === false) {
      return;
    }

    const vehicle = await this.vehicleRepository.findOne({
      where: { id: vehicleId },
      relations: { academy: true }
    });
    const academyId = vehicle?.academy?.id;

    // Mark vehicle as operating (DB에서도 운행 중 상태가 아니면 좀비 부활 차단)
    const wasOperating = this.operatingVehicles.get(vehicleId) === true;
    if (!wasOperating && vehicle && vehicle.isOperating === false) {
      // 종료된 차량의 잔여 패킷은 무시 (명시적 start-operation / driverOperationStatus로만 재개)
      return;
    }
    this.operatingVehicles.set(vehicleId, true);
    if (!wasOperating) {
      const statusTarget = academyId
        ? this.server.to(`vehicle_${vehicleId}`).to(academyStaffRoom(academyId))
        : this.server.to(`vehicle_${vehicleId}`);
      statusTarget.emit('vehicleOperatingStatus', {
        vehicleId,
        isOperating: true,
        timestamp: new Date().toISOString(),
      });
    }

    const room = `vehicle_${vehicleId}`;
    const payload = {
      vehicleId,
      lat,
      lng,
      remainingSeconds: data?.remainingSeconds ?? null,
      remainingMeters: data?.remainingMeters ?? null,
      nextStopName: data?.nextStopName ?? null,
      nextStopEtaSeconds: data?.nextStopEtaSeconds ?? null,
      speedKmh: data?.speedKmh ?? null,
      isStaffPayload: true,
      timestamp: new Date().toISOString(),
    };

    // 차량 방에는 학부모도 있으므로 다음 정류장의 원아 '이름'은 빼고 원아 번호만 보낸다 (학부모 앱은 내 아이 번호와 비교)
    const publicPayload = {
      ...payload,
      isStaffPayload: false,
      nextStopName: null,
      nextStopStudentId: Number(data?.nextStopStudentId) || null,
    };

    // 최신 버스 위치 캐시 업데이트
    this.latestVehicleLocations.set(vehicleId, publicPayload);
    this.latestStaffVehicleLocations.set(vehicleId, payload);

    // 차량 방(그 차를 타는 원아의 학부모·기사·교사)과 기관 교직원 방에만 보낸다. 다른 차량 학부모에게는 가지 않는다.
    this.server.to(room).emit('locationUpdated', publicPayload);
    if (academyId) {
      this.server.to(academyStaffRoom(academyId)).emit('locationUpdated', payload);
    }

    // 도착 2분 전 / 유치원 도착 5분 전 지오펜싱 / 유치원 도착 알림 (TakeMe 알림+푸시는 routingService 가 발송, 여기서는 실시간 화면용 소켓 브로드캐스트)
    try {
      const notificationsToEmit = await this.routingService.checkArrivalAndNotify(
        vehicleId,
        lat,
        lng,
        data?.speedKmh ?? null,
        data?.remainingSeconds ?? null,
      );
      for (const noti of notificationsToEmit) {
        const { parentUserId, ...rest } = noti as any;
        if (rest.kind === 'ACADEMY_ARRIVAL_SOON' && rest.academyId) {
          this.server.to(academyStaffRoom(Number(rest.academyId))).emit('academyArrivalSoon', rest);
          this.server.to(academyAdminRoom(Number(rest.academyId))).emit('directorAlert', {
            id: `arr5m-${rest.vehicleId}-${Date.now()}`,
            category: 'GENERAL',
            title: rest.title,
            message: rest.message,
            timestamp: rest.timestamp,
            data: rest,
          });
          continue;
        }
        if (!parentUserId) continue;
        // PROGRESS: 학부모 화면의 '몇 정거장 전' 진행 막대 / 그 외: 도착 임박·유치원 도착
        this.server.to(`user_${parentUserId}`).emit(rest.kind === 'PROGRESS' ? 'busProgress' : 'busArriving', rest);
      }
    } catch (e) {
      console.error('Error during checkArrivalAndNotify:', e);
    }
  }
}
