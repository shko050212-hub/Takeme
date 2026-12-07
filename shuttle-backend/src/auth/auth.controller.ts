import { Controller, Post, Get, Body, Delete, Query, BadRequestException, ForbiddenException, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Get('session-check')
  @UseGuards(JwtAuthGuard)
  sessionCheck(@Req() req: any) {
    return { ok: true, userId: req.user?.sub, sessionId: req.user?.sessionId };
  }

  @Post('email/send')
  sendEmail(@Req() req: Request, @Body('email') email: string, @Body('type') type?: 'register' | 'withdraw') {
    const rawIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.ip || '127.0.0.1';
    return this.authService.sendEmailVerification(email, rawIp, type);
  }

  @Post('email/verify')
  verifyEmail(@Body() body: { email: string; code: string }) {
    return this.authService.verifyEmailCode(body.email, body.code);
  }

  @Post('verify-auth-code')
  verifyAuthCode(@Body('authCode') authCode: string) {
    return this.authService.verifyAuthCode(authCode);
  }

  @Post('register')
  register(@Body() body: any) {
    return this.authService.register(body);
  }

  @Post('otp/verify')
  async verifyOtpSetup(@Body() body: { userId: number; token: string }) {
    return this.authService.verifyOtpSetup(body.userId, body.token);
  }

  @Delete('account')
  @UseGuards(JwtAuthGuard)
  async deleteAccount(@Req() req: any, @Query('email') email: string) {
    const requesterEmail = String(req?.user?.email || '').trim().toLowerCase();
    const targetEmail = String(email || requesterEmail).trim().toLowerCase();
    if (!targetEmail) throw new BadRequestException('이메일이 필요합니다.');
    const role = String(req?.user?.role || '');
    const isAdmin = role === 'SUPER_ADMIN' || role === 'ACADEMY_ADMIN';
    if (!isAdmin && requesterEmail !== targetEmail) {
      throw new ForbiddenException('본인 계정만 탈퇴할 수 있습니다.');
    }
    return this.authService.deleteAccount(targetEmail, req.user);
  }

  @Post('login')
  login(@Req() req: Request, @Body() body: any) {
    const rawIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.ip || '127.0.0.1';
    return this.authService.login(body, rawIp);
  }

  @Post('refresh')
  refresh(@Req() req: Request, @Body('refreshToken') refreshToken: string) {
    const rawIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.ip || '127.0.0.1';
    return this.authService.refreshToken(refreshToken, rawIp);
  }

  @Post('self-unlock/send')
  sendSelfUnlock(@Req() req: Request, @Body('email') email: string) {
    const rawIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.ip || '127.0.0.1';
    return this.authService.sendSelfUnlockCode(email, rawIp);
  }

  @Post('self-unlock/verify')
  verifySelfUnlock(@Body() body: { email: string; code: string }) {
    return this.authService.verifySelfUnlockCode(body.email, body.code);
  }

  @Post('self-unlock/sms/send')
  sendSelfUnlockSms(@Req() req: Request, @Body() body: { email: string; phone?: string }) {
    const rawIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.ip || '127.0.0.1';
    return this.authService.sendSelfUnlockSmsCode(body.email, body.phone, rawIp);
  }

  @Post('self-unlock/sms/verify')
  verifySelfUnlockSms(@Body() body: { email: string; code: string }) {
    return this.authService.verifySelfUnlockSmsCode(body.email, body.code);
  }

}
