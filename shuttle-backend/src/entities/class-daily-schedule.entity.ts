import { Entity, PrimaryGeneratedColumn, Column, UpdateDateColumn, Index } from 'typeorm';

export interface ClassDailyScheduleItem {
  id: number;
  time: string;
  title: string;
  desc: string;
}

@Entity('class_daily_schedules')
@Index(['academyId', 'className'])
export class ClassDailySchedule {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'int' })
  academyId: number;

  @Column({ type: 'varchar', length: 100 })
  className: string;

  @Column({ type: 'json', nullable: true })
  items: ClassDailyScheduleItem[];

  @Column({ type: 'varchar', length: 100, nullable: true })
  updatedByName: string | null;

  @UpdateDateColumn()
  updatedAt: Date;
}
