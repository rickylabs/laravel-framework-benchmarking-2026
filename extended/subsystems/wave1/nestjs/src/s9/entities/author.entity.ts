import { Column, Entity, OneToMany, PrimaryGeneratedColumn } from "typeorm";
import { Chirp } from "./chirp.entity";

@Entity({ name: "authors" })
export class Author {
  @PrimaryGeneratedColumn({ type: "bigint" })
  id!: string | number;

  @Column({ type: "varchar", length: 255 })
  username!: string;

  @OneToMany(() => Chirp, (chirp) => chirp.author)
  chirps!: Chirp[];
}
