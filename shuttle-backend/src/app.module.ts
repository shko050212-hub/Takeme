import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { loadSecretsJson } from './config/secrets-json.config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from './auth/auth.module';
import { RoutingModule } from './routing/routing.module';
import { User } from './entities/user.entity';
import { Academy } from './entities/academy.entity';
import { Vehicle } from './entities/vehicle.entity';
import { Student } from './entities/student.entity';
import { StudentSchedule } from './entities/student-schedule.entity';
import { ScheduleOverride } from './entities/schedule-override.entity';
import { Notification } from './entities/notification.entity';
import { OperationLog } from './entities/operation-log.entity';
import { ParentMessage } from './entities/parent-message.entity';
import { AcademyHoliday } from './entities/academy-holiday.entity';
import { PickupPoint } from './entities/pickup-point.entity';
import { ChatRoom } from './entities/chat-room.entity';
import { ChatRoomMember } from './entities/chat-room-member.entity';
import { ChatMessage } from './entities/chat-message.entity';
import { BoardPost } from './entities/board-post.entity';
import { BoardComment } from './entities/board-comment.entity';
import { BoardPostRead } from './entities/board-post-read.entity';
import { StudentInvite } from './entities/student-invite.entity';
import { AuditLog } from './entities/audit-log.entity';
import { YearlyZoneMapping } from './entities/yearly-zone-mapping.entity';
import { Attendance } from './entities/attendance.entity';
import { AttendanceSubmission } from './entities/attendance-submission.entity';
import { CloudDocument } from './entities/cloud-document.entity';
import { LegalExpiry } from './entities/legal-expiry.entity';
import { ParentModule } from './parent/parent.module';
import { TeacherModule } from './teacher/teacher.module';
import { ChatModule } from './chat/chat.module';
import { ApprovalRequest } from './entities/approval-request.entity';
import { ApprovalModule } from './approval/approval.module';
import { DirectionsModule } from './directions/directions.module';
import { MediaAsset } from './entities/media-asset.entity';
import { MediaModule } from './media/media.module';
import { UserDevice } from './entities/user-device.entity';
import { ClassDailySchedule } from './entities/class-daily-schedule.entity';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.development', '.env'],
      // 네이버 길찾기 인증키 등은 shuttle-backend/secrets.json 에 넣을 수 있다 (secrets.example.json 참고)
      load: [loadSecretsJson],
    }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'postgres',
        host: config.get<string>('DB_HOST', 'localhost'),
        port: Number(config.get('DB_PORT', 5432)),
        username: config.get<string>('DB_USERNAME') || config.get<string>('DB_USER', 'postgres'),
        password: config.get<string>('DB_PASSWORD', 'takeme123'),
        database: config.get<string>('DB_NAME', 'postgres'),
        entities: [
          User,
          Academy,
          Vehicle,
          Student,
          StudentSchedule,
          ScheduleOverride,
          Notification,
          OperationLog,
          ParentMessage,
          AcademyHoliday,
          PickupPoint,
          ChatRoom,
          ChatRoomMember,
          ChatMessage,
          ApprovalRequest,
          BoardPost,
          BoardComment,
          BoardPostRead,
          StudentInvite,
          AuditLog,
          YearlyZoneMapping,
          Attendance,
          AttendanceSubmission,
          CloudDocument,
          LegalExpiry,
          MediaAsset,
          UserDevice,
          ClassDailySchedule,
        ],
        synchronize: true,
        ssl: config.get<string>('DB_SSL') === 'true' ? { rejectUnauthorized: false } : false,
      }),
    }),
    AuthModule,
    RoutingModule,
    ParentModule,
    TeacherModule,
    ChatModule,
    ApprovalModule,
    DirectionsModule,
    MediaModule,
  ],
})
export class AppModule {}
