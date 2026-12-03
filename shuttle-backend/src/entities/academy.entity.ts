import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, OneToOne, JoinColumn, OneToMany } from 'typeorm';
import { User } from './user.entity';

@Entity('academies')
export class Academy {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  name: string;

  @Column({ default: 0 })
  vehicleCount: number;

  @Column({ nullable: true })
  roadAddress: string;

  @Column({ nullable: true })
  latitude: string;

  @Column({ nullable: true })
  longitude: string;

  @Column({ nullable: true })
  authCode: string; // Used for students to register and link to this academy

  @Column({ nullable: true })
  kakaoPlaceId: string;

  @Column({ type: 'varchar', nullable: true })
  businessNumber?: string | null; // 사업자 등록번호 (예: 123-45-67890)

  @Column({ type: 'varchar', default: 'KINDERGARTEN' })
  educationLevel: string; // 'KINDERGARTEN' | 'ELEMENTARY' | 'MIDDLE_HIGH'

  @Column({ type: 'float', default: 6.0 })
  operatingRadiusKm: number; // 학원 기준 운행 권역 반경 (KM, 기본 6KM)

  @OneToOne(() => User)
  @JoinColumn()
  owner: User;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
