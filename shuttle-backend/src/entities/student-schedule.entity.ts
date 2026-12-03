import { Entity, PrimaryGeneratedColumn, Column, ManyToOne } from 'typeorm';
import { Student } from './student.entity';
import { Vehicle } from './vehicle.entity';

@Entity('student_schedules')
export class StudentSchedule {
  @PrimaryGeneratedColumn()
  id: number;

  @ManyToOne(() => Student, student => student.schedules, { onDelete: 'CASCADE' })
  student: Student;

  @Column()
  type: string; // 'BOARDING' | 'ALIGHTING'

  @Column()
  dayOfWeek: string; // 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'

  @Column()
  address: string;

  @Column({ type: 'varchar', nullable: true })
  stopName: string | null; // 탑승지/하차지 별칭 (예: 경동대 정문, 덕계역 1번출구)

  @Column({ type: 'float', nullable: true })
  latitude: number | null;

  @Column({ type: 'float', nullable: true })
  longitude: number | null;

  @Column({ type: 'varchar', nullable: true })
  time: string | null; // 요일·방향별 예상 승하차 시간 (예: '08:15', '16:30')

  @Column({ type: 'boolean', default: true })
  isRiding: boolean; // 해당 요일·방향 실제 탑승 여부 (금요일 미탑승 등)

  @Column({ type: 'int', default: 1 })
  round: number; // 운행 회차 (기본 1차, 추후 다회차 확장 대비)

  @Column({ type: 'boolean', default: false })
  isManualVehicle: boolean; // 원장이 해당 요일·방향 차량을 수동 지정했는지 여부

  @Column({ default: false })
  isCustomLocation: boolean; // Indicates if this is a parent-requested custom location

  @ManyToOne(() => Vehicle, { nullable: true, onDelete: 'SET NULL' })
  assignedVehicle: Vehicle | null;
}
