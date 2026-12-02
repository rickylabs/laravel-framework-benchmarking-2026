import { Injectable, NotFoundException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { Chirp } from "../entities/chirp.entity";

export const PAGE_SIZE = 50;
export const MAX_PAGE = Math.floor(Number.MAX_SAFE_INTEGER / PAGE_SIZE);

export interface AuthorDto {
  id: number;
  username: string;
  created_at: string;
  updated_at: string;
}

export interface ChirpDto {
  id: number;
  text: string;
  author_id: number;
  created_at: string;
  updated_at: string;
  author: AuthorDto;
}

export interface ChirpPageDto {
  count: number;
  next: string | null;
  previous: string | null;
  results: ChirpDto[];
}

function toIsoTimestamp(value: Date | string | null | undefined): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string" && value.length > 0) {
    const normalized = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
    const date = new Date(normalized);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
    return value;
  }
  return new Date(0).toISOString();
}

function toChirpDto(chirp: Chirp): ChirpDto {
  const authorId = Number(chirp.authorId);
  return {
    id: Number(chirp.id),
    text: chirp.text,
    author_id: authorId,
    created_at: toIsoTimestamp(chirp.createdAt),
    updated_at: toIsoTimestamp(chirp.updatedAt),
    author: {
      id: Number(chirp.author.id),
      username: chirp.author.username,
      created_at: toIsoTimestamp(chirp.author.createdAt),
      updated_at: toIsoTimestamp(chirp.author.updatedAt),
    },
  };
}

@Injectable()
export class ChirpsService {
  constructor(
    @InjectRepository(Chirp)
    private readonly chirpRepo: Repository<Chirp>,
  ) {}

  async list(page: number): Promise<ChirpPageDto> {
    const count = await this.chirpRepo.count();
    const lastPage = count > 0 ? Math.ceil(count / PAGE_SIZE) : 1;

    if (page > lastPage) {
      throw new NotFoundException("Invalid page.");
    }

    const offset = (page - 1) * PAGE_SIZE;
    const rows = await this.chirpRepo
      .createQueryBuilder("chirp")
      .leftJoinAndSelect("chirp.author", "author")
      .orderBy("chirp.id", "DESC")
      .skip(offset)
      .take(PAGE_SIZE)
      .getMany();

    return {
      count,
      next: page < lastPage ? `/api/v1/chirps?page=${page + 1}` : null,
      previous: page > 1 ? `/api/v1/chirps?page=${page - 1}` : null,
      results: rows.map(toChirpDto),
    };
  }

  async findOne(id: number): Promise<ChirpDto> {
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new NotFoundException("Chirp not found.");
    }

    const chirp = await this.chirpRepo
      .createQueryBuilder("chirp")
      .leftJoinAndSelect("chirp.author", "author")
      .where("chirp.id = :id", { id })
      .getOne();

    if (!chirp) {
      throw new NotFoundException("Chirp not found.");
    }

    return toChirpDto(chirp);
  }
}
