import { StudentInvite } from '../entities/student-invite.entity';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { MeController } from './me.controller';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { User } from '../entities/user.entity';
import { Academy } from '../entities/academy.entity';
import { Student } from '../entities/student.entity';
import { Vehicle } from '../entities/vehicle.entity';
import { UserDevice } from '../entities/user-device.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([User, Academy, Student, Vehicle, UserDevice, StudentInvite]),
    JwtModule.registerAsync({
      global: true,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const secret = config.get<string>('JWT_SECRET') || process.env.JWT_SECRET || 'TakemeJwtSecretKey2026!@#$%^';
        const disableJwtExpiration =
          (config.get<string>('DISABLE_JWT_EXPIRATION') || process.env.DISABLE_JWT_EXPIRATION) === 'true';
        const expiresIn = (config.get<string>('JWT_EXPIRES_IN') || process.env.JWT_EXPIRES_IN || '60m') as any;
        return {
          secret,
          signOptions: disableJwtExpiration ? {} : { expiresIn },
          verifyOptions: disableJwtExpiration ? { ignoreExpiration: true } : {},
        };
      },
    }),
  ],
  controllers: [AuthController, MeController],
  providers: [AuthService, JwtAuthGuard],
  exports: [AuthService, JwtAuthGuard, TypeOrmModule],
})
export class AuthModule {}
