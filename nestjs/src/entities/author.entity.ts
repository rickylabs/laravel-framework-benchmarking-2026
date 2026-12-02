import {
  Column,
  CreateDateColumn,
  Entity,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";
import { Chirp } from "./chirp.entity";

@Entity({ name: "authors" })
export class Author {
  @PrimaryGeneratedColumn({ type: "bigint", unsigned: true })
  id!: string | number;

  @Column({ type: "varchar", length: 255 })
  username!: string;

  @CreateDateColumn({ name: "created_at", type: "timestamp", nullable: true })
  createdAt!: Date | string | null;

  @UpdateDateColumn({ name: "updated_at", type: "timestamp", nullable: true })
  updatedAt!: Date | string | null;

  @OneToMany(() => Chirp, (chirp) => chirp.author)
  chirps!: Chirp[];
}
