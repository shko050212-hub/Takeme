import { Controller, Post, Get, Body, Query, BadRequestException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AuthEmail, Roles } from '../auth/auth-user.decorator';
import { ParentService } from './parent.service';
import { OverrideType } from '../entities/schedule-override.entity';

@ApiTags('parent')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Roles('PARENT', 'STUDENT')
@Controller('parent')
export class ParentController {
  constructor(private readonly parentService: ParentService) {}

  @Post('override')
  async createOverride(
    @AuthEmail() email: string, 
    @Body('targetDate') targetDate: string,
    @Body('overrideType') overrideType: string,
    @Body('reason') reason: string,
    @Body('studentId') studentId?: number,
    @Body('endDate') endDate?: string,
  ) {
    if (!email || !targetDate || !overrideType) {
      throw new BadRequestException('필수 정보가 누락되었습니다.');
    }
    
    const type = overrideType as OverrideType;
    if (![OverrideType.ABSENCE, OverrideType.CHANGE_LOCATION].includes(type)) {
      throw new BadRequestException('잘못된 신청 유형입니다.');
    }

    return this.parentService.createOverride(email, targetDate, type, reason, studentId ? Number(studentId) : undefined, endDate);
  }

  @Post('register-info')
  async registerInfo(
    @AuthEmail() email: string,
    @Body() payload: any
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.parentService.registerInfo(email, payload);
  }

  @Get('notifications')
  async getNotifications(
    @AuthEmail() authEmail: string,
    @Query('email') queryEmail?: string,
  ) {
    const email = authEmail || queryEmail;
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.parentService.getNotifications(email);
  }

  @Get('notifications/unread-count')
  async getUnreadCount(
    @AuthEmail() authEmail: string,
    @Query('email') queryEmail?: string,
  ) {
    const email = authEmail || queryEmail;
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.parentService.getUnreadNotificationCount(email);
  }

  @Get('class-board')
  async getClassBoard(
    @AuthEmail() authEmail: string,
    @Query('email') queryEmail?: string,
    @Query('postType') postType?: string,
  ) {
    const email = authEmail || queryEmail;
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.parentService.getClassBoard(email, postType);
  }

  @Post('notifications/read-all')
  async readAllNotifications(
    @AuthEmail() authEmail: string,
    @Body('email') bodyEmail?: string,
    @Query('email') queryEmail?: string,
  ) {
    const email = authEmail || bodyEmail || queryEmail;
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.parentService.readAllNotifications(email);
  }

  @Get('notification-settings')
  async getNotificationSettings(@AuthEmail() email: string) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.parentService.getNotificationSettings(email);
  }

  @Post('notification-settings')
  async updateNotificationSettings(
    @AuthEmail() email: string,
    @Body() body: { notifyShuttleOperation?: boolean; notifyBoardPost?: boolean }
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.parentService.updateNotificationSettings(email, body);
  }

  @Get('route')
  async getRoute(
    @AuthEmail() email: string,
    @Query('studentId') studentId?: string,
    @Query('direction') direction?: string
  ) {
    if (!email) throw new BadRequestException('Email is required');
    const parsedStudentId = studentId ? parseInt(studentId, 10) : undefined;
    return this.parentService.getRoute(email, parsedStudentId, direction);
  }

  @Get('route-path')
  async getRoutePath(
    @AuthEmail() email: string,
    @Query('studentId') studentId?: string,
    @Query('direction') direction?: string,
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    const parsedStudentId = studentId ? parseInt(studentId, 10) : undefined;
    return this.parentService.getRoutePath(email, parsedStudentId, direction);
  }

  @Post('message')
  async createMessage(
    @AuthEmail() email: string,
    @Body('targetRoles') targetRoles: string[],
    @Body('message') message: string
  ) {
    if (!email) throw new BadRequestException('Email is required');
    return this.parentService.createMessage(email, targetRoles, message);
  }

  @Post('read-message')
  async readMessage(
    @AuthEmail() authEmail: string,
    @Body('messageId') messageId?: number,
    @Body('notificationKey') notificationKey?: string,
    @Body('email') bodyEmail?: string,
    @Query('email') queryEmail?: string,
  ) {
    const email = authEmail || bodyEmail || queryEmail;
    if (!email) throw new BadRequestException('Email is required');
    return this.parentService.readMessage({ messageId, notificationKey }, email);
  }

  @Get('today-schedule')
  async getTodaySchedule(
    @AuthEmail() email: string,
    @Query('studentId') studentIdQuery?: string,
  ) {
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    const studentId = studentIdQuery ? Number(studentIdQuery) : undefined;
    return this.parentService.getTodaySchedule(email, studentId);
  }

  @Get('my-child')
  async getMyChild(
    @AuthEmail() authEmail: string,
    @Query('email') queryEmail?: string
  ) {
    const email = authEmail || queryEmail;
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.parentService.getMyChild(email);
  }

  @Get('my-children')
  async getMyChildren(
    @AuthEmail() authEmail: string,
    @Query('email') queryEmail?: string
  ) {
    const email = authEmail || queryEmail;
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.parentService.getMyChildren(email);
  }

  @Post('my-child/allergies')
  async updateChildAllergies(
    @AuthEmail() authEmail: string,
    @Body('email') bodyEmail: string,
    @Body('allergies') allergies: string,
    @Body('studentId') studentId?: number,
  ) {
    const email = authEmail || bodyEmail;
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.parentService.updateChildAllergies(email, allergies, studentId ? Number(studentId) : undefined);
  }

  @Get('profile')
  async getProfile(
    @AuthEmail() authEmail: string,
    @Query('email') queryEmail?: string
  ) {
    const email = authEmail || queryEmail;
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.parentService.getProfile(email);
  }

  /** 내 아이의 원아·보호자 정보와 빠진 필수 칸 (studentId 없으면 내 아이 전체) — 로그인한 본인 것만 */
  @Get('child-info')
  async getChildInfo(@AuthEmail() authEmail: string, @Query('studentId') studentId?: string) {
    if (!authEmail) throw new BadRequestException('로그인이 필요합니다.');
    return this.parentService.getChildInfo(authEmail, studentId ? Number(studentId) : undefined);
  }

  /** 원아·보호자 정보 저장 (성별·연령·주보호자·비상연락망·알레르기·전달사항, 주소는 비어 있을 때만) */
  @Post('child-info')
  async updateChildInfo(@AuthEmail() authEmail: string, @Body() body: any) {
    if (!authEmail) throw new BadRequestException('로그인이 필요합니다.');
    return this.parentService.updateChildInfo(authEmail, body || {});
  }

  /** 자녀 연결 해제 */
  @Post('child-info/unlink')
  async unlinkChild(@AuthEmail() authEmail: string, @Body('studentId') studentId: number) {
    if (!authEmail) throw new BadRequestException('로그인이 필요합니다.');
    return this.parentService.unlinkChild(authEmail, Number(studentId));
  }

  /** 초등 학생 초대 코드 발급 */
  @Post('student-invite')
  async issueStudentInvite(
    @AuthEmail() authEmail: string,
    @Body() body: { studentId?: number; consent?: boolean },
  ) {
    if (!authEmail) throw new BadRequestException('로그인이 필요합니다.');
    return this.parentService.issueStudentInvite(
      authEmail,
      body?.studentId != null ? Number(body.studentId) : undefined,
      Boolean(body?.consent),
    );
  }

  /** 초등 학생 초대 코드 상태 조회 */
  @Get('student-invite')
  async getStudentInviteStatus(@AuthEmail() authEmail: string) {
    if (!authEmail) throw new BadRequestException('로그인이 필요합니다.');
    return this.parentService.getStudentInviteStatus(authEmail);
  }

  @Post('update-phone')
  async updatePhone(
    @AuthEmail() authEmail: string,
    @Body('email') bodyEmail: string,
    @Body('phone') phone: string
  ) {
    const email = authEmail || bodyEmail;
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.parentService.updatePhone(email, phone);
  }

  @Post('change-password')
  async changePassword(
    @AuthEmail() authEmail: string,
    @Body('email') bodyEmail: string,
    @Body('currentPassword') currentPassword: string,
    @Body('newPassword') newPassword: string
  ) {
    const email = authEmail || bodyEmail;
    if (!email) throw new BadRequestException('이메일이 필요합니다.');
    return this.parentService.changePassword(email, currentPassword, newPassword);
  }
}
