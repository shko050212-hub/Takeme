import { Controller, Get, Post, Body, Query, BadRequestException, Param, UseGuards, SetMetadata, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AuthEmail, Roles } from '../auth/auth-user.decorator';
import { TeacherService } from './teacher.service';

@ApiTags('teacher')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Roles('DRIVER', 'TEACHER')
@Controller('teacher')
export class TeacherController {
  constructor(private readonly teacherService: TeacherService) {}

  @Get('students')
  async getStudents(@AuthEmail() email: string, @Query('mode') mode?: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.getStudents(email, mode);
  }

  @Get('my-vehicle')
  async getMyVehicle(@AuthEmail() email: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.getMyVehicle(email);
  }

  @Get('route')
  async getRoute(@AuthEmail() email: string, @Query('mode') mode?: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.getRoute(email, mode);
  }

  @Post('route-path')
  async saveRoutePath(
    @AuthEmail() email: string,
    @Body('vehicleId') vehicleId?: number,
    @Body('path') path?: { lat: number; lng: number }[],
    @Body('progressIndex') progressIndex?: number,
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.saveRoutePath(email, vehicleId, path, progressIndex);
  }

  @Get('route-path')
  async getRoutePath(@AuthEmail() email: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.getTeacherRoutePath(email);
  }

  @Roles('DRIVER', 'TEACHER', 'ACADEMY_ADMIN', 'SUPER_ADMIN', 'DESK_STAFF')
  @Get('vehicle/:vehicleId/live-route')
  async getVehicleLiveRoute(
    @AuthEmail() email: string,
    @Param('vehicleId') vehicleId: string,
    @Query('mode') mode?: string,
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.getVehicleLiveRoute(email, Number(vehicleId), mode);
  }

  @Get('inbox')
  async getInbox(@AuthEmail() email: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.getInbox(email);
  }

  @Get('notifications')
  async getNotifications(@AuthEmail() email: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.getTeacherNotifications(email);
  }

  @Get('notifications/unread-count')
  async getUnreadNotificationCount(@AuthEmail() email: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.getTeacherUnreadCount(email);
  }

  @Post('notifications/read-all')
  async readAllNotifications(@AuthEmail() email: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.markAllTeacherNotificationsRead(email);
  }

  @Post('notifications/read')
  async readNotification(
    @AuthEmail() email: string,
    @Body('id') id?: number,
    @Body('key') key?: string,
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.markTeacherNotificationRead(email, id, key);
  }

  @Get('operation-logs')
  async getOperationLogs(@AuthEmail() email: string, @Query('month') month: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.getOperationLogs(email, month);
  }

  @Roles('ACADEMY_ADMIN', 'SUPER_ADMIN')
  @Post('reset-all-absent')
  async resetAllAbsent() {
    return this.teacherService.resetAllAbsentStudents();
  }

  @Post('board')
  @Post('board-student')
  async boardStudent(
    @AuthEmail() email: string,
    @Body() body: { studentId: number; reason?: string; mode?: string },
    @Query('mode') queryMode?: string,
  ) {
    const mode = body?.mode || queryMode;
    return this.teacherService.boardStudent(email, body.studentId, body.reason, mode);
  }

  @Post('unboard-student')
  async unboardStudent(
    @AuthEmail() email: string,
    @Body() body: { studentId: number; mode?: string },
    @Query('mode') queryMode?: string,
  ) {
    if (!email || !body?.studentId) throw new BadRequestException('필수 정보 누락');
    return this.teacherService.unboardStudent(email, body.studentId, body?.mode || queryMode);
  }

  @Post('escort/check-in')
  async checkInEscort(@AuthEmail() email: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.checkInEscort(email);
  }

  @Get('escort/status')
  async getEscortStatus(@AuthEmail() email: string, @Query('vehicleId') vehicleId?: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.getEscortStatus(email, vehicleId ? parseInt(vehicleId, 10) : undefined);
  }

  @Post('skip-student')
  async skipStudent(@AuthEmail() email: string, @Body() body: { studentId: number }) {
    return this.teacherService.skipStudent(email, body.studentId);
  }

  @Post('start-operation')
  async startOperation(@AuthEmail() email: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.startOperation(email);
  }

  /** 운행 종료. 하차 처리 안 된 원아가 있으면 409(UNDROPPED_STUDENTS, 이름 목록). ignoreUndropped=true 면 기록을 남기고 종료 */
  @Post('end-operation')
  async endOperation(
    @AuthEmail() email: string,
    @Body() body?: { interiorChecked?: boolean; ignoreUndropped?: boolean; mode?: string },
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.endOperation(email, body?.interiorChecked, body?.ignoreUndropped === true, body?.mode);
  }

  /** 하차 처리 */
  @Post('drop-student')
  async dropStudent(
    @AuthEmail() email: string,
    @Body() body: { studentId: number; handover?: { type?: string; name?: string; relation?: string; guardianIndex?: number | string } },
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.dropStudent(email, Number(body?.studentId), body?.handover);
  }

  /** 아직 하차 처리 안 된(타고 있는) 원아 */
  @Get('undropped-students')
  async getUndroppedStudents(
    @AuthEmail() email: string,
    @Query('mode') mode?: string,
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.getUndroppedStudents(email, mode);
  }

  @Post('ready-to-depart')
  async readyToDepart(
    @AuthEmail() email: string,
    @Body() body?: { stopName?: string },
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.readyToDepart(email, body?.stopName);
  }

  @Post('driving-event')
  async logDrivingEvent(
    @AuthEmail() email: string,
    @Body() body: { type: string; detail: string },
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.logDrivingEvent(email, body?.type, body?.detail);
  }

  @Post('student/:id/memo')
  async updateMemo(
    @Param('id') studentId: number,
    @AuthEmail() email: string,
    @Body() body: { memo: string },
  ) {
    return this.teacherService.updateMemo(email, studentId, body.memo);
  }

  // 학생 앱이 차량선생님 화면의 QR을 스캔해서 호출하는 API.
  // 호출하는 사람이 학생·학부모이므로, 학생은 토큰으로 확인하고 교사 이메일은 QR 값(body)을 사용한다.
  @Post('student-board')
  @Roles('STUDENT', 'PARENT')
  async studentBoardByQR(
    @AuthEmail() studentEmail: string,
    @Body('teacherEmail') teacherEmail: string,
  ) {
    if (!studentEmail || !teacherEmail) throw new BadRequestException('필수 정보 누락');
    return this.teacherService.studentBoardByQR(studentEmail, teacherEmail);
  }

  @Get('staff')
  async getStaffList(@AuthEmail() email: string) {
    return this.teacherService.getStaffList(email);
  }

  @Get('walk-in-students')
  async getWalkInStudents(@AuthEmail() email: string) {
    return this.teacherService.getWalkInStudents(email);
  }

  @Post('request-ride')
  async requestRide(
    @AuthEmail() email: string,
    @Body('studentId') studentId: number
  ) {
    if (!studentId) throw new BadRequestException('원아 ID가 필요합니다.');
    return this.teacherService.requestRide(email, Number(studentId));
  }

  @Post('send-message')
  @Post('message')
  async sendMessage(
    @AuthEmail() email: string,
    @Body('message') message: string,
    @Body('studentIds') studentIds: number[],
    @Body('parentIds') parentIds: number[] = [],
    @Body('staffUserIds') staffUserIds: number[] = [],
  ) {
    return this.teacherService.sendMessage(email, message, studentIds, parentIds, staffUserIds);
  }

  @Post('reply-message')
  async replyMessage(
    @AuthEmail() email: string,
    @Body('messageId') messageId: number,
    @Body('action') action: 'WAIT' | 'GO_AHEAD',
  ) {
    if (!email || !messageId || !action) throw new BadRequestException('필수 정보 누락');
    return this.teacherService.replyMessage(email, messageId, action);
  }

  @Post('read-message')
  async readMessage(
    @AuthEmail() email: string,
    @Body('messageId') messageId: number,
  ) {
    if (!email || !messageId) throw new BadRequestException('필수 정보 누락');
    return this.teacherService.readMessage(email, messageId);
  }

  @Roles('DRIVER', 'TEACHER', 'HOMEROOM_TEACHER', 'SHUTTLE_TEACHER', 'DESK_STAFF', 'ACADEMY_ADMIN', 'SUPER_ADMIN')
  @Get('academy/attendance-today')
  async getAcademyAttendanceToday(
    @Req() req: any,
    @Query('academyId') academyId: string,
    @Query('date') date?: string,
  ) {
    const isSuper = req?.user?.role === 'SUPER_ADMIN';
    const resolvedAcademyId = isSuper
      ? (academyId ? Number(academyId) : Number(req?.user?.academyId))
      : Number(req?.user?.academyId || academyId);
    if (!resolvedAcademyId || Number.isNaN(resolvedAcademyId)) {
      throw new BadRequestException('academyId가 필요합니다.');
    }
    return this.teacherService.getAcademyAttendanceToday(resolvedAcademyId, date);
  }

  @Get('homeroom/shuttle-status')
  async getHomeroomShuttleStatus(@AuthEmail() email: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.getHomeroomShuttleStatus(email);
  }

  @Get('homeroom/attendance')
  async getHomeroomAttendance(
    @AuthEmail() email: string,
    @Query('date') date?: string,
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.getHomeroomAttendance(email, date);
  }

  @Post('homeroom/attendance')
  async submitHomeroomAttendance(
    @AuthEmail() email: string,
    @Body() body: { date: string; attendances: Array<{ studentId: number; status: any; memo?: string }> },
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.submitHomeroomAttendance(email, body);
  }

  @Post('emergency')
  async triggerEmergency(@AuthEmail() email: string, @Body() body?: { lat?: number; lng?: number }) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.teacherService.triggerEmergency(email, body?.lat, body?.lng);
  }
}
