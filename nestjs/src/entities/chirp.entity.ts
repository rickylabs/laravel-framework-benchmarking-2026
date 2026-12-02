import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";
import { Author } from "./author.entity";

@Entity({ name: "chirps" })
export class Chirp {
  @PrimaryGeneratedColumn({ type: "bigint", unsigned: true })
  id!: string | number;

  @Column({ type: "varchar", length: 255 })
  text!: string;

  @Index("chirps_author_id_index")
  @Column({ name: "author_id", type: "bigint", unsigned: true })
  authorId!: string | number;

  @CreateDateColumn({ name: "created_at", type: "timestamp", nullable: true })
  createdAt!: Date | string | null;

  @UpdateDateColumn({ name: "updated_at", type: "timestamp", nullable: true })
  updatedAt!: Date | string | null;

  @ManyToOne(() => Author, (author) => author.chirps, {
    nullable: false,
    onDelete: "RESTRICT",
  })
  @JoinColumn({ name: "author_id" })
  author!: Author;
}
