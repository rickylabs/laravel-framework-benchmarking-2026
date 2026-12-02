import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from "typeorm";
import { Author } from "./author.entity";

export interface ChirpAttributes {
  category: string;
  priority: number;
  verified: boolean;
  region: string;
}

const isPostgres =
  (process.env.DB_ENGINE || "").toLowerCase() === "postgres" ||
  (process.env.DATABASE_URL || "").startsWith("postgres");

@Entity({ name: "chirps" })
export class Chirp {
  @PrimaryGeneratedColumn({ type: "bigint" })
  id!: string | number;

  @Column({ type: "varchar", length: 255 })
  text!: string;

  @Index("chirps_author_id_idx")
  @Column({ name: "author_id", type: "bigint" })
  authorId!: string | number;

  @Column({ type: isPostgres ? "jsonb" : "json" })
  attributes!: ChirpAttributes | string;

  @Column({ type: "int", default: 0 })
  counter!: number;

  @Column({
    name: "created_at",
    type: isPostgres ? "timestamptz" : "datetime",
    default: () => "CURRENT_TIMESTAMP",
  })
  createdAt!: Date | string;

  @ManyToOne(() => Author, (author) => author.chirps, {
    nullable: false,
    onDelete: "RESTRICT",
  })
  @JoinColumn({ name: "author_id" })
  author!: Author;
}
